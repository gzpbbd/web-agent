export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class EngineApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EngineApiError";
  }
}

export class EngineUnavailableError extends Error {
  constructor(message = "Harness 引擎当前不可用，请确认引擎已启动") {
    super(message);
    this.name = "EngineUnavailableError";
  }
}
