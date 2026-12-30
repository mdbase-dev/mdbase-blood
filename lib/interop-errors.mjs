export class InteropError extends Error {
  constructor(error,message,details) {
    const info=typeof error==='string'?{code:error,message,details}:error;
    super(info?.message??info?.code??'Invalid bridge reply');
    this.name='InteropError';
    this.code=info?.code??'invalid_reply';
    this.detail=structuredClone(info);
    this.details=this.detail?.details;
  }
  toPortableError(retryable) {
    return {code:this.code,message:this.message,
      ...(this.details===undefined?{}:{details:structuredClone(this.details)}),
      ...(retryable===undefined?{}:{retryable})};
  }
}

export class ActionHandlerError extends Error {
  constructor(status,error) {
    super(error.message);
    this.name='ActionHandlerError';
    this.status=status;
    this.error=error;
  }
}
