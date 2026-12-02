// <copyright file="DocumentContent.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Generic

/// Used on (cref:DocumentContentService).
/// @param syntaxTree The (cref:SyntaxTree) of the document.
/// @param lines The position for line breaks in the document content.
/// @param project The owning project state, if available.
/// @param workspace The owning workspace state, if available. Threaded
/// through so cross-project features (e.g. Go-to-Definition into a sibling
/// `.gsproj`) can reach other projects from a per-document computer.
open class DocumentContent {
    private let directProject ProjectState?
    private let workspaceProjectPath string?

    init(
        syntaxTree SyntaxTree,
        lines IReadOnlyList[int32],
        project ProjectState? = nil,
        workspace WorkspaceState? = nil,
        version int32? = nil
    ) {
        SyntaxTree = syntaxTree
        Lines = lines
        Workspace = workspace
        Version = version
        // Issue #6325: resolve workspace-owned projects through the workspace instead of holding a
        // strong reference, so removing a project makes it eligible for GC even while documents remain open.
        if workspace != nil && project != nil && object.ReferenceEquals(
            workspace.GetProject(project.ProjectFilePath),
            project
        ) {
            workspaceProjectPath = project.ProjectFilePath
            directProject = nil
        } else {
            workspaceProjectPath = nil
            directProject = project
        }
    }

    /// Gets the client's version of the document text, captured with the text when the server
    /// stored it (ADR-0227 D7). `null` when the client gave no version.
    prop Version int32? {
        get;
    }

    /// Returns a copy of this content with another version.
    /// @param version The client's version of the same text.
    /// @returns The copy.
    func WithVersion(version int32?) DocumentContent -> DocumentContent(SyntaxTree, Lines, Project, Workspace, version)

    /// Returns a copy of this content associated with another project.
    /// @param project The replacement owning project, or null to detach.
    /// @returns The copy.
    func WithProject(project ProjectState?) DocumentContent -> DocumentContent(
        SyntaxTree,
        Lines,
        project,
        Workspace,
        Version
    )

    /// Gets the document syntax tree.
    prop SyntaxTree SyntaxTree {
        get;
    }

    /// Gets the document content line breaks.
    prop Lines IReadOnlyList[int32] {
        get;
    }

    /// Gets the owning project state, or null if the file is not part of a live project.
    prop Project ProjectState? {
        get {
            let workspace WorkspaceState? = Workspace
            if workspaceProjectPath != nil && workspace != nil {
                let project ProjectState? = workspace.GetProject(workspaceProjectPath)
                if project != nil {
                    return project
                }
                let filePath = SyntaxTree.Text?.FileName
                return if !string.IsNullOrEmpty(filePath) {
                    workspace.GetProjectForFile(filePath)
                } else {
                    default(ProjectState?)
                }
            }
            return if directProject != nil && !directProject.IsRetired {
                directProject
            } else {
                default(ProjectState?)
            }
        }
    }

    /// Gets the owning workspace state, or null when no workspace is attached
    /// (single-file scenarios and most unit tests). Cross-project Go-to-Definition
    /// reads this to locate sibling projects by their output assembly name; if
    /// the workspace is missing, those features gracefully degrade to
    /// PDB-based navigation or null.
    prop Workspace WorkspaceState? {
        get;
    }
}
