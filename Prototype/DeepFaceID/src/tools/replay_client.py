"""
Dev tool: replay an image or video file into a live verification session over
the server's WebSocket, without a browser or a real camera.

Useful for testing attack scenarios the live UI can't easily reproduce on
demand, e.g. a static-photo presentation attack (hold a single image frame
in place of a live feed) or replaying a pre-recorded clip through the exact
same challenge-response path a real browser session uses.

Usage:
    python src/tools/replay_client.py --input path/to/face.jpg
    python src/tools/replay_client.py --input path/to/clip.mp4 --loop
    python src/tools/replay_client.py --input face.jpg --host 127.0.0.1 --port 27027 \
        --session-name my_test --deepfake-label real --fps 15 --max-seconds 35
"""
import argparse
import asyncio
import json
import ssl
import time

import aiohttp
import cv2


def iter_frames(path, loop):
    ext = path.lower().rsplit(".", 1)[-1]
    if ext in ("jpg", "jpeg", "png", "bmp"):
        img = cv2.imread(path)
        if img is None:
            raise RuntimeError(f"could not read image: {path}")
        while True:
            yield img
            if not loop:
                return

    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError(f"could not open video: {path}")
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                if loop:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    continue
                return
            yield frame
    finally:
        cap.release()


def encode_frame(img, jpeg_quality):
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, jpeg_quality])
    if not ok:
        raise RuntimeError("failed to encode frame")
    return buf.tobytes()


async def run(args):
    ws_url = (
        f"wss://{args.host}:{args.port}/ws"
        f"?session_name={args.session_name}&deepfake_label={args.deepfake_label}"
    )
    ssl_ctx = ssl.create_default_context()
    ssl_ctx.check_hostname = False
    ssl_ctx.verify_mode = ssl.CERT_NONE

    frames = iter_frames(args.input, args.loop)

    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(ws_url, ssl=ssl_ctx) as ws:
            print(f"Connected to {ws_url}")
            start = time.time()
            interval = 1.0 / args.fps

            async def sender():
                for frame in frames:
                    if time.time() - start >= args.max_seconds:
                        return
                    jpeg_bytes = encode_frame(frame, args.jpeg_quality)
                    await ws.send_bytes(jpeg_bytes)
                    await asyncio.sleep(interval)

            send_task = asyncio.create_task(sender())

            try:
                async for msg in ws:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        data = json.loads(msg.data)
                        if data.get("type") == "result":
                            elapsed = time.time() - start
                            print(
                                f"[{elapsed:5.1f}s] action={data.get('action')!r:30} "
                                f"progress={data.get('progress', 0):.2f} "
                                f"status={data.get('status_text')!r} "
                                f"deepfake_score={data.get('deepfake_score')}"
                            )
                            if data.get("final"):
                                print("\n=== FINAL RESULT ===")
                                print(json.dumps(data, indent=2))
                                break
                    elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                        break
                    if time.time() - start > args.max_seconds:
                        print("No final result within time budget; stopping.")
                        break
            finally:
                send_task.cancel()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", required=True, help="image (jpg/png/bmp) or video file to replay")
    parser.add_argument("--loop", action="store_true", help="loop the input instead of stopping when it ends")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=27027)
    parser.add_argument("--session-name", default="replay_test")
    parser.add_argument("--deepfake-label", default="real", choices=["real", "fake", ""])
    parser.add_argument("--fps", type=float, default=15.0)
    parser.add_argument("--jpeg-quality", type=int, default=80)
    parser.add_argument("--max-seconds", type=float, default=35.0, help="stop after this long even with no final result")
    args = parser.parse_args()
    asyncio.run(run(args))


if __name__ == "__main__":
    main()
