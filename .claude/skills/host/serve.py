"""Static file server for the current directory that exits after N idle minutes.
Usage: python serve.py [port] [idle_minutes] [directory]   (defaults: 5180, 15, frontend/dist)"""
import sys, time
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

port = int(sys.argv[1]) if len(sys.argv) > 1 else 5180
idle = float(sys.argv[2]) if len(sys.argv) > 2 else 15
last = time.time()
root = sys.argv[3] if len(sys.argv) > 3 else "frontend/dist"

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=root, **k)

    def handle(self):
        global last
        last = time.time()
        super().handle()
        last = time.time()

srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
srv.timeout = 5
print(f"Serving on port {port}; exits after {idle:g} min idle", flush=True)
while time.time() - last < idle * 60:
    srv.handle_request()
srv.server_close()
print("Idle timeout reached, server stopped", flush=True)
