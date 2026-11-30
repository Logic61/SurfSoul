"""Keep Faiss and PyTorch's Windows OpenMP DLLs in different processes."""
import atexit
import io
import os
from pathlib import Path
import struct
import subprocess
import sys

root = Path(os.environ["SURFCORE_RVC_HOME"])
MAX_SEARCH_BYTES = 32 * 1024 * 1024
# The expanded Daniya index reconstructs about 80 MiB of vectors at load time.
MAX_INDEX_BYTES = 128 * 1024 * 1024


def send(stream, array):
    import numpy as np

    buffer = io.BytesIO()
    np.save(buffer, array, allow_pickle=False)
    size = buffer.tell()
    stream.write(struct.pack("<I", size))
    stream.write(buffer.getbuffer())
    stream.flush()


def receive(stream, *, max_bytes=MAX_SEARCH_BYTES):
    import numpy as np

    size = stream.read(4)
    if len(size) != 4:
        raise EOFError("Faiss worker closed its pipe")
    size, = struct.unpack("<I", size)
    if size > max_bytes:
        raise ValueError("Unexpected Faiss buffer size")
    payload = stream.read(size)
    if len(payload) != size:
        raise EOFError("Incomplete Faiss response")
    return np.load(io.BytesIO(payload), allow_pickle=False)


class WorkerIndex:
    def __init__(self, path):
        self.searches = 0
        self.process = subprocess.Popen(
            [sys.executable, "-B", str(Path(__file__).resolve()), path],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        atexit.register(self.close)
        self.vectors = receive(self.process.stdout, max_bytes=MAX_INDEX_BYTES)
        self.ntotal = len(self.vectors)

    def reconstruct_n(self, start, count):
        return self.vectors[start:start + count]

    def search(self, query, k):
        if k != 8:
            raise ValueError("This audition uses eight nearest neighbours")
        send(self.process.stdin, query)
        result = receive(self.process.stdout), receive(self.process.stdout)
        self.searches += 1
        return result

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()


if __name__ == "__main__":
    sys.path[:0] = [str(root / "faiss-deps"), str(root / "deps")]
    import faiss

    faiss.omp_set_num_threads(2)
    index = faiss.read_index(sys.argv[1])
    send(sys.stdout.buffer, index.reconstruct_n(0, index.ntotal))
    while True:
        try:
            query = receive(sys.stdin.buffer)
        except EOFError:
            break
        scores, neighbours = index.search(query, k=8)
        send(sys.stdout.buffer, scores)
        send(sys.stdout.buffer, neighbours)
