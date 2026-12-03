# Local stand-in for the upstream (tor-2026-10-10): answers every request with the exact header lines it received, so
# test-local.sh can check that no client address header crosses the gateway. Test only; never deployed.
# v1-route 2026-12-03: optional `host port` arguments (test-routes.sh binds 127.0.0.1); none = 0.0.0.0:8081 as before.
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Echo(BaseHTTPRequestHandler):
    def reply(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        body = ("%s %s\n%s" % (self.command, self.path, self.headers.as_string())).encode()
        self.send_response(200)
        self.send_header("content-type", "text/plain")
        self.send_header("content-length", str(len(body)))
        self.send_header("set-cookie", "probe=1")
        self.send_header("access-control-allow-origin", "*")
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_OPTIONS = reply

    def log_message(self, *a):
        pass


HOST, PORT = (sys.argv[1], int(sys.argv[2])) if len(sys.argv) > 2 else ("0.0.0.0", 8081)
ThreadingHTTPServer((HOST, PORT), Echo).serve_forever()
