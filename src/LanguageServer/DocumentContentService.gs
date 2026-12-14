// <copyright file="DocumentContentService.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import GSharp.LanguageServer.Protocol
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
import System.Linq

/// Service to maintain document content and share it across handlers.
open class DocumentContentService {
    private let documentContents ConcurrentDictionary[string, DocumentContent] = ConcurrentDictionary[
        string,
        DocumentContent
    ]()

    /// Gets all documents currently in the buffer.
    prop AllDocuments IEnumerable[KeyValuePair[string, DocumentContent]] -> this.documentContents

    /// Adds a document to the service buffer.
    /// @param key Document Uri.
    /// @param content Document content.
    /// @seealso DocumentContent
    func AddOrUpdate(key string, content DocumentContent) {
        this.documentContents.AddOrUpdate(key, content, (_ string, _ DocumentContent) -> content)
    }

    /// Gets the content of a document if it exists in the buffer.
    /// @param key Document Uri.
    /// @param content Document content.
    /// @returns Whether or not the operation succeeded.
    /// @seealso DocumentContent
    open func TryGet(key string, @NotNullWhen(true) out content DocumentContent?) bool {
        return this.documentContents.TryGetValue(key, out content)
    }

    /// Removes a document content.
    /// @param key Document Uri.
    /// @returns Whether or not the operation succeeded.
    func TryRemove(key string) bool {
        return this.documentContents.TryRemove(key, out _)
    }

    /// Re-associates or detaches open documents after a project is removed or recreated
    /// (issue #6325).
    /// @param workspace The workspace used to resolve each open document's current project.
    internal func ReassociateProjects(workspace WorkspaceState) {
        for pair in this.documentContents.ToArray() {
            let current = pair.Value
            let uri DocumentUri? = DocumentUri.From(pair.Key)
            let filePath = uri?.GetFileSystemPath()
            let resolved ProjectState? = if !string.IsNullOrEmpty(filePath) {
                workspace.GetProjectForFile(filePath)
            } else {
                default(ProjectState?)
            }
            if !object.ReferenceEquals(current.Project, resolved) {
                this.documentContents.TryUpdate(pair.Key, current.WithProject(resolved), current)
            }
        }
    }
}
