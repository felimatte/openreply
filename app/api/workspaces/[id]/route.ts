import { deleteEmptyWorkspace, requireWorkspaceOrigin, requireWorkspaceUser, WorkspaceManagementError, workspaceManagementErrorResponse, workspaceSelectionResponse } from "@/lib/workspace-management";
import { resolveUserWorkspace } from "@/lib/workspace-selection";

export const runtime = "nodejs";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireWorkspaceOrigin(request);
    const user = await requireWorkspaceUser();
    const { id } = await params;
    const open = await resolveUserWorkspace(user.id);
    if (!open || open.workspaceId === id) throw new WorkspaceManagementError(409, "WORKSPACE_IN_USE");
    await deleteEmptyWorkspace(user.id, id);
    // Another tab may have left the deleted workspace as this browser's selection.
    return workspaceSelectionResponse(request, { id: open.workspace.id, name: open.workspace.name });
  } catch (error) { return workspaceManagementErrorResponse(error); }
}
