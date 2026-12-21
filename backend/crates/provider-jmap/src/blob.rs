// SPDX-License-Identifier: AGPL-3.0-only
//! Blob download and upload (RFC 8620 §6). Downloads stream chunk by chunk into the caller's sink with a byte
//! bound and an idle deadline; nothing is buffered whole or written anywhere by this crate (I-06). Uploads
//! are checked against `maxSizeUpload` before a byte is sent and limited to `maxConcurrentUpload`.

use bytes::Bytes;
use egress::Resolve;
use hyper::Method;
use serde_json::Value;
use tokio::io::{AsyncWrite, AsyncWriteExt};

use crate::client::JmapClient;
use crate::error::{JmapError, Result};
use crate::http::{self, Request};
use crate::session::{expand_template, valid_id};

/// An uploaded blob.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedBlob {
    /// Blob id (usable in `Email/import` or as an attachment).
    pub blob_id: String,
    /// Size the server stored.
    pub size: u64,
    /// Media type the server recorded.
    pub media_type: String,
}

fn valid_media_type(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= 255
        && t.contains('/')
        && t.bytes()
            .all(|b| b.is_ascii_graphic() && b != b'"' && b != b'\\')
}

/// The end (exclusive, through the empty line) of the header block in `bytes`, searching from `from`.
fn header_end(bytes: &[u8], from: usize) -> Option<usize> {
    let tail = &bytes[from..];
    let crlf = tail
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4);
    let lf = tail.windows(2).position(|w| w == b"\n\n").map(|i| i + 2);
    match (crlf, lf) {
        (Some(a), Some(b)) => Some(from + a.min(b)),
        (a, b) => a.or(b).map(|i| from + i),
    }
}

/// The degraded header block of `head` cut at `max` bytes (P16.31): the complete header fields that start and end
/// within the first `max` bytes (a folded continuation line never ends a field early), followed by an empty line in
/// the same line ending, so the result is still a well-formed (shorter) header block. Needs `head.len() > max`.
fn truncate_header_block(mut head: Vec<u8>, max: usize) -> Vec<u8> {
    let cut = (1..=max.min(head.len().saturating_sub(1)))
        .rev()
        .find(|&i| head[i - 1] == b'\n' && head[i] != b' ' && head[i] != b'\t')
        .unwrap_or(0);
    head.truncate(cut);
    if cut >= 2 && head[cut - 2] != b'\r' {
        head.push(b'\n');
    } else {
        head.extend_from_slice(b"\r\n");
    }
    head
}

/// Appends one response chunk to the header block read so far; `Some` once the block is decided. The bound applies to
/// where the block ends, never to where a chunk ends (P16.32): a block whose empty line ends within `max` bytes is
/// returned whole, any longer block degrades through [`truncate_header_block`], however the response was chunked.
fn push_head_chunk(head: &mut Vec<u8>, chunk: &[u8], max: usize) -> Option<Vec<u8>> {
    // a terminator may straddle the chunk boundary
    let from = head.len().saturating_sub(3);
    head.extend_from_slice(chunk);
    if let Some(end) = header_end(head, from).filter(|&end| end <= max) {
        head.truncate(end);
        return Some(std::mem::take(head));
    }
    // past the bound, whether or not the empty line came in this chunk: degrade (the cut reads only `head[..=max]`)
    if head.len() > max {
        return Some(truncate_header_block(std::mem::take(head), max));
    }
    None
}

impl<R: Resolve> JmapClient<R> {
    /// Starts the download of blob `blob_id` (status 200 checked; the body is not read yet).
    async fn open_download(&self, blob_id: &str, media_type: &str) -> Result<http::Response> {
        if !valid_id(blob_id) || !valid_media_type(media_type) {
            return Err(JmapError::InvalidRequest);
        }
        let url = expand_template(
            &self.session.download_url,
            &[
                ("accountId", self.session.mail_account.as_str()),
                ("blobId", blob_id),
                ("name", "blob"),
                ("type", media_type),
            ],
        );
        let url = self.guarded(&url).await?;
        let resp = {
            let _permit = self
                .requests
                .acquire()
                .await
                .map_err(|_| JmapError::ConnectionClosed)?;
            self.send(Request {
                method: Method::GET,
                url: &url,
                auth: Some(&self.auth_header),
                content_type: None,
                accept: "*/*",
                body: Bytes::new(),
            })
            .await?
        };
        if resp.status != 200 {
            return Err(http::status_error(&resp));
        }
        Ok(resp)
    }

    /// Streams blob `blob_id` into `sink`, refusing more than `max_bytes` ([`JmapError::ResponseTooLarge`];
    /// the sink then holds a prefix the caller must discard). Returns the number of bytes written.
    pub async fn download_blob<W: AsyncWrite + Unpin>(
        &self,
        blob_id: &str,
        media_type: &str,
        max_bytes: u64,
        sink: &mut W,
    ) -> Result<u64> {
        let mut resp = self.open_download(blob_id, media_type).await?;
        if resp.declared_over(max_bytes) {
            return Err(JmapError::ResponseTooLarge);
        }
        let mut written = 0u64;
        while let Some(chunk) = resp.chunk(self.limits.stream_idle_timeout).await? {
            if written + chunk.len() as u64 > max_bytes {
                return Err(JmapError::ResponseTooLarge);
            }
            sink.write_all(&chunk).await.map_err(|_| JmapError::Io)?;
            written += chunk.len() as u64;
        }
        sink.flush().await.map_err(|_| JmapError::Io)?;
        Ok(written)
    }

    /// The header block of message blob `blob_id` (P16 review r1): reads only until the first empty line (CRLF or
    /// bare LF) and returns the bytes through it; the rest of the blob is never read. A blob that ends first is
    /// returned whole. A header block longer than `max_header_bytes` degrades instead of failing (P16.31): reading stops
    /// there and the complete header fields within the bound are returned as a shorter, well-formed header block.
    pub async fn download_blob_head(
        &self,
        blob_id: &str,
        media_type: &str,
        max_header_bytes: u64,
    ) -> Result<Vec<u8>> {
        let mut resp = self.open_download(blob_id, media_type).await?;
        let max = usize::try_from(max_header_bytes).unwrap_or(usize::MAX);
        let mut head: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk(self.limits.stream_idle_timeout).await? {
            if let Some(done) = push_head_chunk(&mut head, &chunk, max) {
                return Ok(done);
            }
        }
        Ok(head)
    }

    /// Uploads `data` as one blob of `media_type`.
    pub async fn upload_blob(&self, media_type: &str, data: Bytes) -> Result<UploadedBlob> {
        if !valid_media_type(media_type) {
            return Err(JmapError::InvalidRequest);
        }
        if data.len() as u64 > self.session.limits.max_size_upload {
            return Err(JmapError::RequestTooLarge);
        }
        let url = expand_template(
            &self.session.upload_url,
            &[("accountId", self.session.mail_account.as_str())],
        );
        let url = self.guarded(&url).await?;
        let _upload = self
            .uploads
            .acquire()
            .await
            .map_err(|_| JmapError::ConnectionClosed)?;
        let resp = self
            .send(Request {
                method: Method::POST,
                url: &url,
                auth: Some(&self.auth_header),
                content_type: Some(media_type),
                accept: "application/json",
                body: data,
            })
            .await?;
        if !(200..300).contains(&resp.status) {
            return Err(http::status_error(&resp));
        }
        let raw = resp.read_all(64 << 10, self.limits.body_timeout).await?;
        let v: Value = serde_json::from_slice(&raw).map_err(|_| JmapError::Protocol)?;
        let blob_id = v
            .get("blobId")
            .and_then(Value::as_str)
            .filter(|s| valid_id(s))
            .ok_or(JmapError::Protocol)?
            .to_owned();
        Ok(UploadedBlob {
            blob_id,
            size: v.get("size").and_then(Value::as_u64).unwrap_or(0),
            media_type: v
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or(media_type)
                .to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{header_end, push_head_chunk, truncate_header_block};

    /// The header block `push_head_chunk` yields for `blob` delivered in chunks of the given sizes (rest in one).
    fn read_head(blob: &[u8], sizes: &[usize], max: usize) -> Vec<u8> {
        let mut head = Vec::new();
        let mut rest = blob;
        let mut sizes = sizes.iter();
        while !rest.is_empty() {
            let n = sizes.next().map_or(rest.len(), |&n| n.min(rest.len()));
            let (chunk, tail) = rest.split_at(n);
            rest = tail;
            if let Some(done) = push_head_chunk(&mut head, chunk, max) {
                return done;
            }
        }
        head
    }

    #[test]
    fn the_header_bound_does_not_depend_on_chunk_boundaries() {
        // P16.32: a block whose empty line ends just past the bound degrades the same way however it is chunked
        let blob = b"A: 1\r\nB: 22\r\nSubject: late\r\n\r\nbody";
        let end = 30; // through the empty line
        assert_eq!(header_end(blob, 0), Some(end));
        let max = end - 3; // within the bound: the A and B fields, not Subject
        let degraded = b"A: 1\r\nB: 22\r\n\r\n".to_vec();
        // the terminator in the chunk that crosses the bound; the bound crossed before the terminator arrives;
        // byte by byte; and the whole blob in one chunk
        for sizes in [
            vec![max - 3, 64],
            vec![max + 1, 64],
            vec![1; blob.len()],
            vec![],
        ] {
            assert_eq!(read_head(blob, &sizes, max), degraded, "chunks {sizes:?}");
        }
        // a block that ends exactly at the bound is whole in every chunking, trailing body bytes notwithstanding
        for sizes in [vec![end - 1, 64], vec![1; blob.len()], vec![]] {
            assert_eq!(
                read_head(blob, &sizes, end),
                &blob[..end],
                "chunks {sizes:?}"
            );
        }
        // LF-only blocks follow the same rule
        let lf = b"A: 1\nB: 22\nSubject: late\n\nbody";
        for sizes in [vec![22, 64], vec![1; lf.len()], vec![]] {
            assert_eq!(
                read_head(lf, &sizes, 24),
                b"A: 1\nB: 22\n\n",
                "chunks {sizes:?}"
            );
        }
    }

    #[test]
    fn an_oversized_header_block_keeps_only_its_complete_fields() {
        let cut = |h: &[u8], max| truncate_header_block(h.to_vec(), max);
        // the field straddling the bound is dropped whole, the block is closed in its own line ending
        assert_eq!(cut(b"A: 1\r\nB: 22\r\nC: 3", 9), b"A: 1\r\n\r\n");
        assert_eq!(cut(b"A: 1\nB: 22\nC: 3", 8), b"A: 1\n\n");
        // a folded continuation line is part of its field: never cut between them
        assert_eq!(cut(b"A: 1\r\nB: 2\r\n 2b\r\nC: 3", 14), b"A: 1\r\n\r\n");
        assert_eq!(
            cut(b"A: 1\r\nB: 2\r\n 2b\r\nC: 3", 19),
            b"A: 1\r\nB: 2\r\n 2b\r\n\r\n"
        );
        // a boundary exactly at the bound counts; one huge first field leaves an empty header block
        assert_eq!(cut(b"A: 1\r\nB: 2", 6), b"A: 1\r\n\r\n");
        assert_eq!(cut(b"Received: xxxxxxxxxxxx", 8), b"\r\n");
    }

    #[test]
    fn the_header_block_ends_at_the_first_empty_line() {
        assert_eq!(header_end(b"A: 1\r\n\r\nbody", 0), Some(8));
        assert_eq!(header_end(b"A: 1\n\nbody\r\n\r\n", 0), Some(6));
        assert_eq!(header_end(b"A: 1\r\nB: 2\r\n", 0), None);
        // a terminator straddling chunks: searched from the end of the earlier chunk ("A: 1\r\n\r") minus three
        assert_eq!(header_end(b"A: 1\r\n\r\n", 7 - 3), Some(8));
    }
}
