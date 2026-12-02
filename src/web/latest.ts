// "Newest request wins": each call to the tracker starts a request and returns
// a check that stays true only while no later request has started. An answer
// that arrives after a newer request began is stale and should be dropped.
export function latestOnly(): () => () => boolean {
  let last = 0;
  return () => {
    const seq = ++last;
    return () => seq === last;
  };
}
