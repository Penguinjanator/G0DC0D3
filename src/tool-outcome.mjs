// A successful tool transport alone cannot substantiate an execution or test claim.
export function toolSucceeded(data = {}) {
  const result = data.result || {};
  if (data.ok === false || data.status === 'fail' || data.status === 'failed' || result.ok === false || result.skipped
      || result.isError || result.timedOut || result.cancelled || result.drainUncertain || result.detachedObserved) return false;
  if (data._compacted === 'masked') return data.ok === true;
  if (data.name === 'process.run') return result.exitCode === 0;
  if (data.name === 'check.run') return result.status === 'pass';
  return true;
}
