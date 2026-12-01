#!/usr/bin/env python3
"""
What a full copy's install Job hands back to afk sealed (AFK-10068): its
stdin, encrypted to afk's one-run key, as throwaway-job.ts's `unseal` reads
it. The tools image the Job runs has python3 and no openssl, so this is
RSA-OAEP (SHA-256 for hash and MGF1, RFC 8017) in the standard library alone.

  python3 -I deploy/copy/seal.py <modulus hex>:<exponent hex> < secret

Prints one base64 line: a block of the key's size for each piece of the
input, in order. Nothing of the input is printed.
"""
import base64
import hashlib
import os
import sys

H = 32


def mgf1(seed, length):
    out = b""
    for i in range((length + H - 1) // H):
        out += hashlib.sha256(seed + i.to_bytes(4, "big")).digest()
    return out[:length]


def oaep(m, k):
    l_hash = hashlib.sha256(b"").digest()
    db = l_hash + b"\x00" * (k - len(m) - 2 * H - 2) + b"\x01" + m
    seed = os.urandom(H)
    masked_db = bytes(a ^ b for a, b in zip(db, mgf1(seed, k - H - 1)))
    masked_seed = bytes(a ^ b for a, b in zip(seed, mgf1(masked_db, H)))
    return b"\x00" + masked_seed + masked_db


def seal(data, n, e):
    k = (n.bit_length() + 7) // 8
    piece = k - 2 * H - 2
    blocks = b""
    for i in range(0, max(len(data), 1), piece):
        em = int.from_bytes(oaep(data[i:i + piece], k), "big")
        blocks += pow(em, e, n).to_bytes(k, "big")
    return base64.b64encode(blocks).decode()


def main():
    if len(sys.argv) != 2 or ":" not in sys.argv[1]:
        sys.exit("usage: seal.py <modulus hex>:<exponent hex> < secret")
    n_hex, e_hex = sys.argv[1].split(":", 1)
    n, e = int(n_hex, 16), int(e_hex, 16)
    if n.bit_length() < 2048:
        sys.exit("✗ the seal key is shorter than 2048 bits")
    print(seal(sys.stdin.buffer.read(), n, e))


if __name__ == "__main__":
    main()
