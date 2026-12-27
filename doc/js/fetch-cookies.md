# fetch() cookies

`fetch()` keeps cookies only for requests with `credentials: 'include'`: those
store the `Set-Cookie` headers of their responses and send what matches. Any
other request neither stores nor sends. There is one jar per process, in
memory (`lib/lws/cookies.js`).

The rules are those of RFC 6265, without a public suffix list:

- a cookie is known by name, domain and path, a new one replaces the old
- without `Domain` it goes back to the host that set it, and to no other
- `Domain` must be the request's host or a parent of it with a dot in it,
  never an IP address, else the cookie is dropped
- **not covered:** `Domain=co.uk` and the like pass that test
- without a `Path` starting with `/` the path is the directory of the request
- a `Secure` cookie is set over https only and sent over https only
- `Max-Age` wins over `Expires`; a time in the past deletes the cookie
- `HttpOnly` and `SameSite` are ignored: there is no document or page origin

Every hop of a redirect gets the cookies of its own URL, and the cookies a 3xx
sets are stored. A `cookie` header of the caller is sent as it is, followed by
the jar's; the caller's headers object is not changed.
