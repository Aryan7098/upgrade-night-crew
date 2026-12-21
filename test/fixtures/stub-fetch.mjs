// A fetch stand-in for tests. Routes map "pathname?search" to a response
// {status?, headers?, body} or to a list of responses served in order (the last
// one repeats). Unknown routes fail the test. Every call is recorded.

export function stubFetch(routes) {
  const calls = [];
  const served = new Map();
  async function fetch(href, init = {}) {
    const url = new URL(href);
    const key = url.pathname + url.search;
    calls.push({ href, key, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    const route = routes[key];
    if (route === undefined) throw new Error(`stubFetch: no route for ${init.method ?? 'GET'} ${key}`);
    const list = Array.isArray(route) ? route : [route];
    const index = served.get(key) ?? 0;
    served.set(key, index + 1);
    const { status = 200, headers = {}, body = null } = list[Math.min(index, list.length - 1)];
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(status === 204 ? null : text, { status, headers });
  }
  return { fetch, calls };
}
