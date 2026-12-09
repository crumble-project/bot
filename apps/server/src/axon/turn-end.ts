export class TurnEnds {
  private readonly ended = new Set<string>();

  private static key(conversationId: string, operationId: string): string {
    return JSON.stringify([conversationId, operationId]);
  }

  mark(conversationId: string, operationId: string): void {
    this.ended.add(TurnEnds.key(conversationId, operationId));
  }

  consume(conversationId: string, operationId: string): boolean {
    return this.ended.delete(TurnEnds.key(conversationId, operationId));
  }
}
