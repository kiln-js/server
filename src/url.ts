// Extract the pathname from a request URL without allocating a URL object.
// The render hot path only needs the path; origins and query strings are
// parsed on demand by the few features that actually use them.
export function pathnameOf(url: string): string {
  const proto = url.indexOf("://");
  const start = proto === -1 ? 0 : url.indexOf("/", proto + 3);
  if (start < 0) return "/";
  let stop = url.length;
  const q = url.indexOf("?", start);
  const h = url.indexOf("#", start);
  if (q !== -1) stop = q;
  if (h !== -1 && h < stop) stop = h;
  return url.slice(start, stop);
}
