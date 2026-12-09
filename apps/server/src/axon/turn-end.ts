export class TurnEnds {
  private readonly ended = new Set<string>();

  mark(operationId: string): void {
    this.ended.add(operationId);
  }

  consume(operationId: string): boolean {
    return this.ended.delete(operationId);
  }
}
