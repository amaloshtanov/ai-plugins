class DaemonRequestError extends Error {
  constructor(message, requestWritten, options) {
    super(message, options);
    this.name = "DaemonRequestError";
    this.requestWritten = requestWritten;
  }
}

class DaemonAuthenticationRejectedError extends DaemonRequestError {
  constructor() {
    super("daemon authentication failed before dispatch", true);
    this.name = "DaemonAuthenticationRejectedError";
  }
}

class DaemonRequestCancelledError extends DaemonRequestError {
  constructor(requestWritten) {
    super("daemon request cancelled", requestWritten);
    this.name = "DaemonRequestCancelledError";
  }
}

class DaemonRequestTimedOutError extends DaemonRequestError {
  constructor(requestWritten, timeoutMs) {
    super("daemon request timed out", requestWritten);
    this.name = "DaemonRequestTimedOutError";
    this.timeoutMs = timeoutMs;
  }
}

export {
  DaemonRequestCancelledError,
  DaemonRequestError,
  DaemonAuthenticationRejectedError,
  DaemonRequestTimedOutError
};
