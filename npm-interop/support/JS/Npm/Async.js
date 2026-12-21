export const attempt = start => handlers => () => {
  let value;
  try {
    value = start();
  } catch (reason) {
    return handlers.onThrow(reason)();
  }
  return handlers.onSuccess(value)();
};

export const observe = start => handlers => () => {
  let pending = handlers;
  const finish = deliver => {
    if (pending === undefined) return;
    const active = pending;
    pending = undefined;
    deliver(active);
  };
  let promise;
  try {
    promise = start();
  } catch (reason) {
    finish(h => h.onThrow(reason)());
    return () => {};
  }
  // Keep both reactions attached after cancellation so a late rejection
  // is consumed without calling into the cancelled PureScript computation.
  Promise.resolve(promise).then(
    value => finish(h => h.onSuccess(value)()),
    reason => finish(h => h.onReject(reason)())
  );
  return () => finish(h => h.onCancel());
};
