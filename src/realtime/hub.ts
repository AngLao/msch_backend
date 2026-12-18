import { WebSocket } from 'ws';

class Hub {
  private readonly connections = new Map<string, Set<WebSocket>>();

  add(userId: string, socket: WebSocket): void {
    let set = this.connections.get(userId);
    if (!set) {
      set = new Set();
      this.connections.set(userId, set);
    }
    set.add(socket);
  }

  remove(userId: string, socket: WebSocket): void {
    const set = this.connections.get(userId);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) this.connections.delete(userId);
  }

  sendToUser(userId: string, frame: unknown): void {
    const set = this.connections.get(userId);
    if (!set || set.size === 0) return;
    const text = JSON.stringify(frame);
    for (const socket of set) {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
    }
  }

  sendToUsers(userIds: Iterable<string>, frame: unknown): void {
    for (const userId of userIds) this.sendToUser(userId, frame);
  }

  closeUser(userId: string, code = 4000, reason = 'logged out'): void {
    const set = this.connections.get(userId);
    if (!set) return;
    for (const socket of set) {
      try {
        socket.close(code, reason);
      } catch {
        // 连接可能已关闭
      }
    }
    this.connections.delete(userId);
  }

  userIds(): string[] {
    return [...this.connections.keys()];
  }

  stats(): { sockets: number; users: number } {
    let sockets = 0;
    let users = 0;
    for (const set of this.connections.values()) {
      let open = 0;
      for (const socket of set) {
        if (socket.readyState === WebSocket.OPEN) open += 1;
      }
      sockets += open;
      if (open > 0) users += 1;
    }
    return { sockets, users };
  }

  closeAll(): void {
    for (const set of this.connections.values()) {
      for (const socket of set) {
        try {
          socket.close(1001, 'server shutting down');
        } catch {
          // 忽略关闭失败
        }
      }
    }
    this.connections.clear();
  }
}

export const hub = new Hub();
