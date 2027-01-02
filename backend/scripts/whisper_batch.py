"""Single-process batch transcription for local openai-whisper.

Loads the checkpoint once and transcribes every WAV in order, writing one
OpenAI-Whisper compatible JSON per clip plus a JSON progress line per clip.
"""

import argparse
import json
import os
import sys

import whisper


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--language", default="Chinese")
    parser.add_argument("--fp16", default="True")
    parser.add_argument("--device", choices=["cpu"], default=None)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("wavs", nargs="+")
    args = parser.parse_args()

    try:
        model = whisper.load_model(args.model, **({"device": args.device} if args.device else {}))
    except Exception as exc:  # noqa: BLE001 - surface actionable runtime failure to the backend task
        print(f"whisper.load_model failed: {exc}", file=sys.stderr, flush=True)
        return 1

    fp16 = str(args.fp16).lower() != "false"
    for index, wav in enumerate(args.wavs):
        result = model.transcribe(
            wav,
            language=args.language,
            word_timestamps=True,
            fp16=fp16,
            verbose=False,
        )
        out_path = os.path.join(args.out_dir, f"clip-{index}.json")
        with open(out_path, "w", encoding="utf-8") as fp:
            json.dump(result, fp, ensure_ascii=False)
        words = sum(len(seg.get("words") or []) for seg in result.get("segments") or [])
        print(json.dumps({"index": index, "words": words}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
