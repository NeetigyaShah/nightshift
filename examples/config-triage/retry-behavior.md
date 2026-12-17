# Sample service: retry behavior

`service.retries` is the number of additional attempts after a transient failure. Lowering it gives the service fewer chances to recover before returning an error to the caller.
