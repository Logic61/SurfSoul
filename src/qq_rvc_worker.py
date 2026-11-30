"""Local stdin/stdout service for the resident QQ voice converter."""
import contextlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile


def run(runtime, cache, model):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", model):
        raise ValueError("Invalid RVC model name")
    pitch = int(os.environ.get("SURFCORE_RVC_PITCH", "0"))
    index_rate = float(os.environ.get("SURFCORE_RVC_INDEX_RATE", "0.45"))
    if not -12 <= pitch <= 12 or not 0 <= index_rate <= 1:
        raise ValueError("Invalid RVC pitch or index rate")
    os.environ["SURFCORE_RVC_HOME"] = str(runtime)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HOME"] = str(runtime / "inference-cache")
    os.environ["NUMBA_CACHE_DIR"] = str(runtime / "numba-cache")
    os.environ["TORCH_FORCE_WEIGHTS_ONLY_LOAD"] = "1"
    os.environ["APPLIO_CONFIG_FILE"] = str(runtime / "applio-config.json")
    app = runtime / "Applio"
    sys.path[:0] = [str(runtime / dirname) for dirname in ("deps", "runtime-deps", "audio-deps", "Applio")]
    os.chdir(app)
    stdout = sys.stdout

    def reply(message):
        print(json.dumps(message), file=stdout, flush=True)

    with contextlib.redirect_stdout(sys.stderr):
        from rvc.infer.infer import VoiceConverter
        from rvc.infer import pipeline
        from qq_rvc_index import WorkerIndex

        class ResidentConverter(VoiceConverter):
            def cleanup_model(self):
                # Applio's offline entry point normally unloads at the end of each WAV.
                pass

        weight = runtime / "voice" / f"{model}.pth"
        index = runtime / "voice" / f"{model}.index"
        embedding = runtime / "public-models" / "Resources" / "embedders" / "contentvec"
        worker = WorkerIndex(str(index)) if index_rate else None
        if worker is not None:
            pipeline.faiss.read_index = lambda _: worker
        converter = ResidentConverter()

        def convert(source, output):
            searches = worker.searches if worker is not None else 0
            converter.convert_audio(
                audio_input_path=str(source), audio_output_path=str(output),
                model_path=str(weight), index_path=str(index),
                pitch=pitch, f0_method="rmvpe", index_rate=index_rate, protect=0.33,
                embedder_model="custom", embedder_model_custom=str(embedding),
                inference_engine="torch",
            )
            if (worker is not None and worker.searches == searches
                    or not output.is_file() or output.stat().st_size <= 44):
                raise RuntimeError("The conversion did not produce audio with the requested settings")

        try:
            cache.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=cache, prefix="rvc-warmup-") as temp:
                convert(runtime / "warmup.wav", Path(temp) / "warmup.wav")
            reply({"ready": True, "device": converter.config.device})

            for line in sys.stdin:
                job = {}
                try:
                    job = json.loads(line)
                    source = Path(job["source"]).resolve()
                    output = Path(job["output"]).resolve()
                    if (source.parent != cache or output.parent != cache or source.suffix != ".wav"
                            or not output.name.endswith(".tmp.wav") or output.exists()
                            or source.stat().st_size > 20 * 1024 * 1024):
                        raise ValueError("Invalid audio path")
                    convert(source, output)
                    reply({"id": job["id"], "ok": True})
                except Exception:
                    reply({"id": job.get("id"), "ok": False})
        finally:
            if worker is not None:
                worker.close()


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3] if len(sys.argv) > 3 else "woyanisha08")
