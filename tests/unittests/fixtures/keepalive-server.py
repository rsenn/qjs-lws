# HTTP/1.1 keep-alive server for test-fetch-idle-gap.js: answers every
# request with the port the client connects from, so a test can tell whether
# two requests shared a connection.
import signal, socketserver, sys, time

t0 = time.time()

# tells how far a request got, should one hang (BUGS: test-fetch-idle-gap-hang)
def log(port, what):
    print('server: %d ms port %d %s' % ((time.time() - t0) * 1000, port, what), file=sys.stderr, flush=True)

signal.alarm(60)  # a test that exits early cannot leave the server behind

class H(socketserver.StreamRequestHandler):
    def handle(self):
        port = self.client_address[1]
        log(port, 'connected')
        while True:
            if not self.rfile.readline():
                log(port, 'closed by the client')
                return
            log(port, 'request line')
            length = 0
            while True:
                h = self.rfile.readline()
                if h in (b'\r\n', b'\n', b''): break
                if h.lower().startswith(b'content-length:'): length = int(h.split(b':')[1])
            log(port, 'headers, body of %d follows' % length)
            self.rfile.read(length)
            log(port, 'body')
            body = str(port).encode()
            self.wfile.write(b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n' % len(body) + body)

class S(socketserver.ThreadingTCPServer):
    allow_reuse_address = True

server = S(('127.0.0.1', 0), H)
print(server.server_address[1], flush=True)  # listening: the test waits for this
server.serve_forever()
