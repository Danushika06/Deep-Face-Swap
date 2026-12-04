import asyncio
import base64
import json
import ssl
import threading
import time
import traceback
import webbrowser
import cv2
import numpy as np
from pathlib import Path
from aiohttp import web
import settings
from core.liveness_detection_engine import LivenessDetectionEngine


class WebServer:
    def __init__(self, stop_event, video_input, web_output):
        self.stop_event = stop_event
        self.video_input = video_input
        self.web_output = web_output
        self.static_dir = Path(__file__).parent / "static"
        self.sounds_dir = Path(__file__).parent / "sounds"

        self.app = web.Application()
        self._setup_routes()
        self.server_thread = None
        self.loop = None
        self.engine = None
        self.engine_thread = None

        self._modules = None
        self._modules_ready = threading.Event()

    def _setup_routes(self):
        self.app.router.add_get('/', self._serve_index)
        self.app.router.add_static('/static', self.static_dir)
        self.app.router.add_static('/sounds', self.sounds_dir)
        self.app.router.add_get('/ws', self._websocket_handler)
        self.app.router.add_post('/api/enroll-id-photo', self._enroll_id_photo)

    async def _enroll_id_photo(self, request):
        """KYC-style enrolment: lock the identity reference to an uploaded ID
        photo instead of the first live webcam frame."""
        self._modules_ready.wait(timeout=30)
        if self._modules is None:
            return web.json_response({'ok': False, 'error': 'detection modules not ready yet'}, status=503)

        try:
            body = await request.json()
            frame = self._decode_frame(body.get('photo', ''))
        except Exception:
            frame = None

        if frame is None:
            return web.json_response({'ok': False, 'error': 'could not decode photo'}, status=400)

        identity_tracker = self._modules[2]
        ok = identity_tracker.set_reference_from_image(frame)
        if not ok:
            return web.json_response({'ok': False, 'error': 'no usable face embedding in photo'}, status=422)
        return web.json_response({'ok': True})

    async def _serve_index(self, request):
        return web.FileResponse(self.static_dir / 'index.html')

    async def _websocket_handler(self, request):
        session_name = self._read_session_name(request)
        deepfake_label = self._read_deepfake_label(request)
        ws = web.WebSocketResponse()
        await ws.prepare(request)

        self.web_output.set_connection(ws, self.loop)
        self._start_engine(session_name, deepfake_label)

        async for msg in ws:
            if msg.type == web.WSMsgType.BINARY:
                frame = self._decode_frame_bytes(msg.data)
                if frame is not None:
                    height, width = frame.shape[:2]
                    self.video_input.put_frame(frame, width, height)

            elif msg.type == web.WSMsgType.TEXT:
                data = json.loads(msg.data)

                if data.get('type') == 'reset':
                    self._stop_engine()
                    self.video_input.reset()
                    self._start_engine(session_name, deepfake_label)
                    await ws.send_json({'type': 'reset_ack'})
                    continue

                # Legacy base64-JSON frame path, kept for any client not yet
                # switched to the binary protocol (e.g. the replay_client.py dev tool).
                if data.get('type') == 'frame':
                    frame = self._decode_frame(data.get('frame', ''))
                    if frame is not None:
                        self.video_input.put_frame(frame, data.get('width', 640), data.get('height', 480))

            elif msg.type == web.WSMsgType.ERROR:
                break

        self._stop_engine()
        self.web_output.set_connection(None, None)
        return ws

    def _start_engine(self, session_name, deepfake_label):
        settings.set_live_session_output(session_name, deepfake_label)
        self._modules_ready.wait()
        for m in self._modules:
            m.reset()
        self.engine = LivenessDetectionEngine(
            video_input=self.video_input,
            output_modules=[self.web_output],
            stop_event=threading.Event(),
            web_output=self.web_output,
            modules=self._modules,
        )
        self.engine_thread = threading.Thread(target=self._run_engine_safely, daemon=True)
        self.engine_thread.start()

    def _run_engine_safely(self):
        try:
            self.engine.run()
        except Exception:
            traceback.print_exc()
            self.web_output.put_overlay({
                'type': 'error',
                'message': 'The verification engine hit an unexpected error. Please try again.',
            })

    @staticmethod
    def _read_session_name(request):
        return request.rel_url.query.get("session_name", "")

    @staticmethod
    def _read_deepfake_label(request):
        label = request.rel_url.query.get("deepfake_label", "")
        return label if label in ('real', 'fake') else None

    def _stop_engine(self):
        if self.engine:
            self.engine.stop_event.set()
        self.video_input.stop()
        if self.engine_thread and self.engine_thread.is_alive():
            # Generous ceiling: the engine's own finally-block cleanup can wait up to
            # 5s per worker thread (3 passive analyzers + identity tracker) if one is
            # mid-GPU-call when stopped. This must outlast that, or a new session can
            # start while the old one's workers are still technically alive, letting
            # two generations of GPU work run concurrently (the orphaned-thread bug).
            self.engine_thread.join(timeout=20.0)
            if self.engine_thread.is_alive():
                print("WARNING: engine thread did not stop within 20s — starting the next "
                      "session anyway; expect GPU contention with the still-running old one.")
        self.video_input.reset()

    def _decode_frame(self, frame_b64):
        try:
            img_data = base64.b64decode(frame_b64)
            nparr = np.frombuffer(img_data, np.uint8)
            return cv2.imdecode(nparr, cv2.IMREAD_COLOR)
        except Exception:
            return None

    def _decode_frame_bytes(self, frame_bytes):
        try:
            nparr = np.frombuffer(frame_bytes, np.uint8)
            return cv2.imdecode(nparr, cv2.IMREAD_COLOR)
        except Exception:
            return None

    def _run_server(self):
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)
        runner = web.AppRunner(self.app)
        self.loop.run_until_complete(runner.setup())

        ssl_context = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        cert_path = Path(__file__).resolve().parent.parent / "cert.pem"
        key_path = Path(__file__).resolve().parent.parent / "key.pem"
        ssl_context.load_cert_chain(str(cert_path), str(key_path))

        site = web.TCPSite(
            runner,
            settings.config.web_host,
            settings.config.web_port,
            ssl_context=ssl_context
        )

        self.loop.run_until_complete(site.start())
        self.loop.run_forever()

    def _init_modules(self):
        self._modules = LivenessDetectionEngine.load_modules()
        self._modules_ready.set()
        print("All detection modules initialized")

    def start(self):
        threading.Thread(target=self._init_modules, daemon=True).start()

        self.server_thread = threading.Thread(target=self._run_server, daemon=True)
        self.server_thread.start()

        url = f"https://{settings.config.web_host}:{settings.config.web_port}"
        print(f"Web server started on URL: {url}")
        # Auto-launching the OS-default browser here was firing on every restart during
        # development (opening the wrong browser repeatedly) — disabled; open the URL
        # yourself in whichever browser you're using.

    def stop(self):
        self._stop_engine()
        self.stop_event.set()
        if self.loop:
            self.loop.call_soon_threadsafe(self.loop.stop)
        print("Web server stopped.")
