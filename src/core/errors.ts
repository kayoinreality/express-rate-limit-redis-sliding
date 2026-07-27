/** Base class for every error this package throws on purpose. */
export class SlidingWindowError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SlidingWindowError';
  }
}

/** An option was missing, malformed, or contradicted another one. */
export class ConfigurationError extends SlidingWindowError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigurationError';
  }
}

/** Redis could not be reached, or answered with something unexpected. */
export class StoreError extends SlidingWindowError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoreError';
  }
}
