/**
 * The client of a request has hung up, or its response is already over. A resource taken now
 * (an upload slot) would never be given back by the response's 'close' event: it has fired.
 */
export function clientGone(
  req: { destroyed: boolean; socket?: { destroyed: boolean } | null },
  res: { destroyed: boolean; writableEnded: boolean },
): boolean {
  return req.destroyed || req.socket?.destroyed === true || res.destroyed || res.writableEnded;
}
