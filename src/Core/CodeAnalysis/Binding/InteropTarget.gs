// <copyright file="InteropTarget.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Threading

internal shared class InteropTarget {
    private let windows AsyncLocal[bool] = AsyncLocal[bool]()
    private let rejectedAutoChar AsyncLocal[Action[string]?] = AsyncLocal[Action[string]?]()

    internal prop Windows bool -> windows.Value

    internal func Enter(isWindows bool) IDisposable {
        let previous = windows.Value
        windows.Value = isWindows
        return Restore(
            () -> {
                windows.Value = previous
            }
        )
    }

    internal func ObserveAutoChar(observer Action[string]) IDisposable {
        let previous = rejectedAutoChar.Value
        rejectedAutoChar.Value = observer
        return Restore(
            () -> {
                rejectedAutoChar.Value = previous
            }
        )
    }

    internal func ReportAutoChar(field string) {
        rejectedAutoChar.Value?.Invoke(field)
    }

    private class Restore : IDisposable {
        private let restore Action

        internal init(restore Action) {
            this.restore = restore
        }

        func Dispose() {
            restore()
        }
    }
}
