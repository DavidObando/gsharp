// <copyright file="CompilationLease.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Threading

/// Tracks active leases for a (cref:ReferenceResolver) and disposes it after retirement
/// once all in-flight users finish (issue #6325).
/// @remarks `ReferenceResolver.Dispose` forbids disposal during concurrent use. This wrapper
/// packs the retirement flag and active lease count into one 64-bit atomic word so
/// `TryAcquire`, `Release`, and `Retire` run lock-free and dispose the resolver once on the
/// exact transition where the resolver is retired and its active lease count reaches zero.
internal class RetirableReferenceResolver {
    private const RetiredFlag int64 = 1L << 60
    private const CountMask int64 = RetiredFlag - 1L

    private var resolver ReferenceResolver?
    private var state int64 = 0
    private var disposed int32 = 0

    /// Initializes a new instance of the (cref:RetirableReferenceResolver) class.
    /// @param resolver The resolver owned by this wrapper.
    init(resolver ReferenceResolver) {
        this.resolver = resolver ?? throw ArgumentNullException("resolver")
    }

    /// Gets the wrapped resolver while it has not been disposed.
    prop Resolver ReferenceResolver? -> Volatile.Read(&resolver)

    /// Gets a value indicating whether retirement has been requested.
    prop IsRetired bool -> (Volatile.Read(&state) & RetiredFlag) != 0

    /// Gets a value indicating whether the wrapped resolver has been disposed.
    prop IsDisposed bool -> Volatile.Read(&disposed) != 0

    /// Gets the number of active leases currently pinning the resolver.
    prop ActiveLeases int64 -> Volatile.Read(&state) & CountMask

    /// Acquires a lease if retirement has not started.
    /// @returns True when a lease was acquired; false after retirement.
    func TryAcquire() bool {
        while true {
            let current = Volatile.Read(&state)
            if (current & RetiredFlag) != 0 {
                return false
            }
            if Interlocked.CompareExchange(&state, current + 1L, current) == current {
                return true
            }
        }
    }

    /// Releases one active lease and disposes the resolver if it was retired and no leases remain.
    func Release() {
        let updated = Interlocked.Decrement(&state)
        if updated == RetiredFlag {
            DisposeResolverOnce()
        }
    }

    /// Marks this resolver for retirement and disposes it immediately when no leases are active.
    func Retire() {
        var shouldDispose = false
        while true {
            let current = Volatile.Read(&state)
            if (current & RetiredFlag) != 0 {
                return
            }
            let next = current | RetiredFlag
            if Interlocked.CompareExchange(&state, next, current) == current {
                shouldDispose = (current & CountMask) == 0
                break
            }
        }
        if shouldDispose {
            DisposeResolverOnce()
        }
    }

    private func DisposeResolverOnce() {
        if Interlocked.Exchange(&disposed, 1) != 0 {
            return
        }
        let target ReferenceResolver? = Interlocked.Exchange(&resolver, nil)
        target?.Dispose()
    }
}

/// Tracks active leases for a (cref:Compilation) and disposes it after retirement once all
/// in-flight users finish (issue #6326).
/// @remarks Uses a weak reference so tracking superseded or snapshot compilations never pins an
/// otherwise collectable compilation, while still allowing retirement to call `Compilation.Dispose()`
/// and clear `Compilation.semanticModels` dependent handles once active leases reach zero.
internal class RetirableCompilation {
    private const RetiredFlag int64 = 1L << 60
    private const CountMask int64 = RetiredFlag - 1L

    private let weakCompilation WeakReference[Compilation]
    private var state int64 = 0
    private var disposed int32 = 0

    /// Initializes a new instance of the (cref:RetirableCompilation) class.
    /// @param compilation The compilation tracked by this wrapper.
    init(compilation Compilation) {
        if compilation == nil {
            throw ArgumentNullException("compilation")
        }
        this.weakCompilation = WeakReference[Compilation](compilation)
    }

    /// Gets a value indicating whether retirement has been requested.
    prop IsRetired bool -> (Volatile.Read(&state) & RetiredFlag) != 0

    /// Gets a value indicating whether the tracked compilation has been disposed.
    prop IsDisposed bool -> Volatile.Read(&disposed) != 0

    /// Gets the number of active leases currently pinning the compilation.
    prop ActiveLeases int64 -> Volatile.Read(&state) & CountMask

    /// Gets a value indicating whether the tracked compilation is already disposed or collected.
    prop IsCollectableOrDisposed bool -> IsDisposed || !weakCompilation.TryGetTarget(out _)

    /// Acquires a lease if retirement has not started.
    /// @returns True when a lease was acquired; false after retirement.
    func TryAcquire() bool {
        while true {
            let current = Volatile.Read(&state)
            if (current & RetiredFlag) != 0 {
                return false
            }
            if Interlocked.CompareExchange(&state, current + 1L, current) == current {
                return true
            }
        }
    }

    /// Releases one active lease and disposes the compilation if it was retired and no leases remain.
    func Release() {
        let updated = Interlocked.Decrement(&state)
        if updated == RetiredFlag {
            DisposeCompilationOnce()
        }
    }

    /// Marks this compilation for retirement and disposes it immediately when no leases are active.
    func Retire() {
        var shouldDispose = false
        while true {
            let current = Volatile.Read(&state)
            if (current & RetiredFlag) != 0 {
                return
            }
            let next = current | RetiredFlag
            if Interlocked.CompareExchange(&state, next, current) == current {
                shouldDispose = (current & CountMask) == 0
                break
            }
        }
        if shouldDispose {
            DisposeCompilationOnce()
        }
    }

    private func DisposeCompilationOnce() {
        if Interlocked.Exchange(&disposed, 1) != 0 {
            return
        }
        if weakCompilation.TryGetTarget(out var target) {
            target.Dispose()
        }
    }
}

/// Pins the (cref:ReferenceResolver) and (cref:Compilation) backing a request and tracks active
/// compilation leases on the owning (cref:ProjectState) for the lifetime of an in-flight
/// language-server request (issues #6325, #6326).
class CompilationLease : IDisposable {
    private var compilationHolder RetirableCompilation?
    private var resolverHolder RetirableReferenceResolver?
    private var ownerProject ProjectState?

    internal init(
        compilation Compilation,
        resolverHolder RetirableReferenceResolver?,
        ownerProject ProjectState? = nil,
        compilationHolder RetirableCompilation? = nil
    ) {
        Compilation = compilation ?? throw ArgumentNullException("compilation")
        this.resolverHolder = resolverHolder
        this.ownerProject = ownerProject
        this.compilationHolder = compilationHolder
    }

    /// Gets the leased compilation.
    prop Compilation Compilation {
        get;
    }

    /// Releases the compilation, resolver, and project leases. Safe to call more than once.
    func Dispose() {
        let compHolder RetirableCompilation? = Interlocked.Exchange(&compilationHolder, nil)
        let resHolder RetirableReferenceResolver? = Interlocked.Exchange(&resolverHolder, nil)
        let project ProjectState? = Interlocked.Exchange(&ownerProject, nil)
        compHolder?.Release()
        resHolder?.Release()
        project?.ReleaseLease()
    }

    shared {
        /// Wraps a compilation that does not borrow a project-owned resolver.
        /// @param compilation The compilation to wrap.
        /// @returns A lease whose disposal is a no-op.
        internal func Unmanaged(compilation Compilation) CompilationLease -> CompilationLease(compilation, nil)

        /// Acquires a lease for [`content`](paramref)'s project compilation, or wraps [`existing`](paramref)
        /// or a standalone one-tree compilation when no project compilation is acquired.
        /// @param content The document content.
        /// @param existing An already-leased compilation supplied by the caller, if any.
        /// @returns A lease pinning any project-owned resolver until disposed.
        internal func AcquireFor(content DocumentContent, existing Compilation? = nil) CompilationLease {
            if existing != nil {
                return Unmanaged(existing)
            }
            let project ProjectState? = content.Project
            return if project != nil {
                project.AcquireCompilation()
            } else {
                Unmanaged(ServerCompilation.Create(content.SyntaxTree))
            }
        }
    }
}
