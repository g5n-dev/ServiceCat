export class ModelError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly noResponse?: 'empty' | 'timeout',
  ) {
    super(message)
  }
}
