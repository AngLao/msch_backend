export interface HubPeer {
  isOpen(): boolean;
  sendRaw(text: string, onSent?: () => void): void;
  close(): void;
}

class Hub {
  private readonly connections = new Map<string, Set<HubPeer>>();

  add(userId: string, peer: HubPeer): void {
    let set = this.connections.get(userId);
    if (!set) {
      set = new Set();
      this.connections.set(userId, set);
    }
    set.add(peer);
  }

  remove(userId: string, peer: HubPeer): void {
    const set = this.connections.get(userId);
    if (!set) return;
    set.delete(peer);
    if (set.size === 0) this.connections.delete(userId);
  }

  sendToUser(userId: string, frame: unknown): void {
    const set = this.connections.get(userId);
    if (!set || set.size === 0) return;
    const text = `${JSON.stringify(frame)}\n`;
    for (const peer of set) {
      if (peer.isOpen()) peer.sendRaw(text);
    }
  }

  sendToUsers(userIds: Iterable<string>, frame: unknown): void {
    for (const userId of userIds) this.sendToUser(userId, frame);
  }

  closeUser(userId: string): void {
    const set = this.connections.get(userId);
    if (!set) return;
    this.connections.delete(userId);
    for (const peer of set) peer.close();
  }

  userIds(): string[] {
    return [...this.connections.keys()];
  }

  stats(): { sockets: number; users: number } {
    let sockets = 0;
    let users = 0;
    for (const set of this.connections.values()) {
      let open = 0;
      for (const peer of set) {
        if (peer.isOpen()) open += 1;
      }
      sockets += open;
      if (open > 0) users += 1;
    }
    return { sockets, users };
  }

  closeAll(): void {
    const peers = new Set<HubPeer>();
    for (const set of this.connections.values()) {
      for (const peer of set) peers.add(peer);
    }
    this.connections.clear();
    for (const peer of peers) peer.close();
  }
}

export const hub = new Hub();
