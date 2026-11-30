/** An error with the HTTP status the agent answers with. */
export class SandboxError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
