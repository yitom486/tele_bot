import type { PrincipalId } from "../domain/models";
import { isSessionOwnedByUser } from "../domain/rules";
import type { PermissionUseCases } from "../ports/inbound";
import type { PermissionBridgePort, SessionRepositoryPort } from "../ports/outbound";
import type { PendingPermissionDto, PermissionResponsePayloadDto } from "../shared/contracts";

export interface PermissionServiceDeps {
  repo: SessionRepositoryPort;
  bridge: PermissionBridgePort;
}

/**
 * Channel-agnostic tool permission approval use cases enforcing per-user session isolation.
 */
export class PermissionService implements PermissionUseCases {
  constructor(private readonly deps: PermissionServiceDeps) {}

  listPendingForUser(userId: PrincipalId | number): PendingPermissionDto[] {
    return this.deps.bridge.listAllPending().filter((item) => {
      const session = this.deps.repo.getSessionById(item.sessionId);
      return Boolean(session && !session.archived && isSessionOwnedByUser(session, userId));
    });
  }

  listPendingForSession(sessionId: string, userId: PrincipalId | number): PendingPermissionDto[] {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived || !isSessionOwnedByUser(session, userId)) {
      return [];
    }
    return this.deps.bridge.listPendingForSession(sessionId);
  }

  respondToPermission(
    sessionId: string,
    token: string,
    choice: PermissionResponsePayloadDto,
    userId: PrincipalId | number,
  ): { ok: true; statusText: string } | { ok: false; status: 400 | 403 | 404; error: string } {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, status: 404, error: "Session not found" };
    }
    if (!isSessionOwnedByUser(session, userId)) {
      return { ok: false, status: 403, error: "Forbidden: session belongs to another user" };
    }

    const pending = this.deps.bridge
      .listPendingForSession(sessionId)
      .find((item) => item.token === token);
    if (!pending) {
      return { ok: false, status: 404, error: "该审批请求已失效或已被处理" };
    }

    const res = this.deps.bridge.resolvePermission(token, choice);
    if (!res.ok) {
      return { ok: false, status: 400, error: res.error };
    }
    return res;
  }
}
