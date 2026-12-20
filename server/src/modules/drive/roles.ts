/**
 * OpenCloud's role ids, apart from its client so the server's start does not load the client to name them.
 */

/**
 * OpenCloud's unified role ids. Its rule for a file's versions: listing and downloading them needs the role's
 * ListFileVersions, restoring one RestoreFileVersion. Its default share roles (Can view, Can edit) and its default
 * drive viewer carry neither. So OMZ shares and adds viewers with the same roles "including the history": a viewer
 * lists and downloads versions, an editor restores them too. Owners, managers and drive editors always have both.
 * Shares made before keep their role, without the history, until their role is changed.
 */
export const ROLES = {
  viewer: "b1e2218d-eef8-4d4c-b82d-0f1a1b48f3b5",
  folderEditor: "fb6c3e19-e378-47e5-b277-9732f9de6e21",
  fileEditor: "2d00ce52-1fc2-4dbc-8b95-a73b73395f5a",
  spaceViewer: "a8d5fe5e-96e3-418d-825b-534dbdf22b99",
  spaceEditor: "58c63c02-1d89-4572-916a-870abc5a1b7d",
  manager: "312c0871-5ef7-4b3a-85b6-0e4074c64049",
  editorLite: "1c996275-f1c9-4e71-abdf-a42f6495e960",
  viewerWithVersions: "d1e2218d-eef8-4d4c-b82d-0f1a1b48f3b5",
  folderEditorWithVersions: "b8c6e1c9-5d2a-4f0e-9c3b-1a2b3c4d5e6f",
  fileEditorWithVersions: "3d00ce52-1fc2-4dbc-8b95-a73b73395f5a",
  spaceViewerWithVersions: "3de465fc-6e17-4839-8b8a-a77cc497878b",
} as const;

/**
 * The roles the engine offers (its `GRAPH_AVAILABLE_ROLES`). They are every role it enables by default, so shares
 * made with them keep working. The roles including the history that OMZ shares with are offered too (off by default
 * in the engine).
 */
export const AVAILABLE_ROLES: readonly string[] = [
  ROLES.viewer,
  ROLES.spaceViewer,
  ROLES.folderEditor,
  ROLES.spaceEditor,
  ROLES.fileEditor,
  ROLES.editorLite,
  ROLES.manager,
  ROLES.viewerWithVersions,
  ROLES.spaceViewerWithVersions,
  ROLES.folderEditorWithVersions,
  ROLES.fileEditorWithVersions,
];
