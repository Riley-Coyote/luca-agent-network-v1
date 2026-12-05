//! The desktop end of one resident's private request channel, read while a
//! request is open.
//!
//! The channel carries one question or approval at a time, and the desktop
//! serves them in order. It used to read the next line only after the open
//! card resolved, so when the asking side gave up on a card (its turn ended or
//! was replaced, or it timed out), the desktop never heard: the card stayed up
//! answering nothing, and every later card from that resident waited behind
//! it. With cards that wait for hours that is a trap (WP-82).
//!
//! Now one reader thread per connection hands each line over as it arrives,
//! and while a card is open the serve loop asks [`RequestChannel::withdrawn`]
//! whether the asking side has let it go. It has when:
//! - a withdrawal names exactly this card's turn id and ACP request id (a
//!   withdrawal for anything else does nothing);
//! - any other request arrives on this connection: the asking side writes a
//!   request only while holding the channel, which it releases only after
//!   giving the open one up; that request is kept and served next;
//! - the connection closes.
//!
//! A line that carries the withdrawal's type tag is never served as a
//! request, whatever else it holds: a malformed one is ignored, and only its
//! kind is logged, never its content.
//!
//! Nothing here widens the channel: it still serves one request at a time, and
//! a frame can only ever affect the request open on its own connection.

use std::{
    io::{BufRead, BufReader, Read},
    os::unix::net::UnixStream,
    sync::mpsc,
};

use luca_protocol::{ManagedRequestWithdrawalV1, OpaqueId, MANAGED_WITHDRAWAL_PROTOCOL};

/// Same bound the serve loop has always applied to one line.
const MAX_FRAME_BYTES: usize = 64 * 1024;
/// Lines read ahead of the serve loop. A well-behaved asking side never has
/// more than a request and its withdrawal in flight.
const READ_AHEAD: usize = 4;

/// One line from the asking side, or the end of the connection.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Frame {
    Line(String),
    Closed,
}

/// The serve loop's view of one connection.
pub(crate) struct RequestChannel {
    frames: mpsc::Receiver<Frame>,
    /// A request that arrived while another was open, to be served next.
    held: Option<String>,
    closed: bool,
}

/// What one line from the asking side is, as far as withdrawals go.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LineKind {
    /// Not tagged as a withdrawal: a request (or garbage) for the serve loop.
    Request,
    /// A well-formed withdrawal.
    Withdrawal(ManagedRequestWithdrawalV1),
    /// Tagged as a withdrawal but malformed: ignored, never served.
    BadWithdrawal,
}

/// Sort a line by its type tag. Anything carrying the withdrawal tag is a
/// withdrawal, valid or not; it can never be taken for a request.
pub(crate) fn line_kind(line: &str) -> LineKind {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return LineKind::Request;
    };
    if value.get("protocol").and_then(|p| p.as_str()) != Some(MANAGED_WITHDRAWAL_PROTOCOL) {
        return LineKind::Request;
    }
    match serde_json::from_value::<ManagedRequestWithdrawalV1>(value) {
        Ok(frame) if frame.validate().is_ok() => LineKind::Withdrawal(frame),
        _ => {
            // The kind only: the line itself is never logged.
            luca_log!(
                warn,
                "managed request channel: ignored a malformed withdrawal"
            );
            LineKind::BadWithdrawal
        }
    }
}

impl RequestChannel {
    /// Start the reader thread for one connection.
    pub(crate) fn spawn(stream: UnixStream) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        std::thread::Builder::new()
            .name("luca-managed-permission-reader".into())
            .spawn(move || read_frames(stream, &tx))?;
        Ok(Self::from_frames(rx))
    }

    /// A channel over frames supplied directly (tests and the reader thread).
    pub(crate) fn from_frames(frames: mpsc::Receiver<Frame>) -> Self {
        Self {
            frames,
            held: None,
            closed: false,
        }
    }

    /// The next line to serve, waiting for one; `None` once the connection
    /// has closed and nothing is held.
    pub(crate) fn next_line(&mut self) -> Option<String> {
        if let Some(line) = self.held.take() {
            return Some(line);
        }
        if self.closed {
            return None;
        }
        match self.frames.recv() {
            Ok(Frame::Line(line)) => Some(line),
            Ok(Frame::Closed) | Err(_) => {
                self.closed = true;
                None
            }
        }
    }

    /// Whether the connection has closed.
    pub(crate) fn is_closed(&self) -> bool {
        self.closed
    }

    /// Without waiting: has the asking side let go of the open request with
    /// these ids? Safe to call as often as the waiter polls.
    pub(crate) fn withdrawn(&mut self, turn_id: &OpaqueId, acp_request_id: &str) -> bool {
        if self.closed || self.held.is_some() {
            return true;
        }
        loop {
            match self.frames.try_recv() {
                Ok(Frame::Line(line)) => match line_kind(&line) {
                    LineKind::Withdrawal(frame) if frame.withdraws(turn_id, acp_request_id) => {
                        return true
                    }
                    // A withdrawal of some other request, or a malformed one,
                    // changes nothing.
                    LineKind::Withdrawal(_) | LineKind::BadWithdrawal => continue,
                    LineKind::Request => {
                        self.held = Some(line);
                        return true;
                    }
                },
                Ok(Frame::Closed) | Err(mpsc::TryRecvError::Disconnected) => {
                    self.closed = true;
                    return true;
                }
                Err(mpsc::TryRecvError::Empty) => return false,
            }
        }
    }

    /// Without waiting, once a reply to this request has been written: did
    /// an explicit withdrawal of exactly this request arrive first (WP-82)?
    /// It narrows, and cannot close, the window in which a withdrawal and
    /// the reply cross: one still in flight is not seen. Unlike
    /// [`Self::withdrawn`], neither a closed connection nor the next request
    /// counts, since the reply may well have reached the turn before either;
    /// the next request is held to be served, and a withdrawal of it would
    /// come after it.
    pub(crate) fn withdrew_before_reply(
        &mut self,
        turn_id: &OpaqueId,
        acp_request_id: &str,
    ) -> bool {
        if self.closed || self.held.is_some() {
            return false;
        }
        loop {
            match self.frames.try_recv() {
                Ok(Frame::Line(line)) => match line_kind(&line) {
                    LineKind::Withdrawal(frame) if frame.withdraws(turn_id, acp_request_id) => {
                        return true
                    }
                    LineKind::Withdrawal(_) | LineKind::BadWithdrawal => continue,
                    LineKind::Request => {
                        self.held = Some(line);
                        return false;
                    }
                },
                Ok(Frame::Closed) | Err(mpsc::TryRecvError::Disconnected) => {
                    self.closed = true;
                    return false;
                }
                Err(mpsc::TryRecvError::Empty) => return false,
            }
        }
    }
}

/// Read bounded lines until the connection ends or a line is too long, then
/// say the connection closed.
fn read_frames(stream: UnixStream, tx: &mpsc::SyncSender<Frame>) {
    let mut reader = BufReader::new(stream);
    loop {
        let mut line = String::new();
        let bound = u64::try_from(MAX_FRAME_BYTES + 1).unwrap_or(u64::MAX);
        match reader.by_ref().take(bound).read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if line.len() > MAX_FRAME_BYTES || !line.ends_with('\n') => break,
            Ok(_) => {
                if tx.send(Frame::Line(line)).is_err() {
                    return;
                }
            }
        }
    }
    let _ = tx.send(Frame::Closed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn turn() -> OpaqueId {
        OpaqueId::parse("turn-1").unwrap()
    }

    fn withdrawal_line(turn: &str, id: &str) -> String {
        let mut line = serde_json::to_string(&ManagedRequestWithdrawalV1::new(
            OpaqueId::parse(turn).unwrap(),
            id.into(),
        ))
        .unwrap();
        line.push('\n');
        line
    }

    #[test]
    fn an_exact_withdrawal_lets_go_of_the_open_card() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        assert!(!channel.withdrawn(&turn(), "7"));
        tx.send(Frame::Line(withdrawal_line("turn-1", "7")))
            .unwrap();
        assert!(channel.withdrawn(&turn(), "7"));
        // Nothing is held: the next request is read normally.
        tx.send(Frame::Line("{\"next\":1}\n".into())).unwrap();
        assert_eq!(channel.next_line().as_deref(), Some("{\"next\":1}\n"));
    }

    #[test]
    fn a_withdrawal_for_an_unknown_or_other_request_does_nothing() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        tx.send(Frame::Line(withdrawal_line("turn-1", "8")))
            .unwrap();
        tx.send(Frame::Line(withdrawal_line("turn-2", "7")))
            .unwrap();
        assert!(!channel.withdrawn(&turn(), "7"));
        assert!(!channel.is_closed());
    }

    #[test]
    fn a_malformed_withdrawal_is_never_held_as_a_request() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        let too_long = "x".repeat(luca_protocol::MAX_ACP_REQUEST_ID_BYTES + 1);
        let bad = format!(
            "{{\"protocol\":\"{MANAGED_WITHDRAWAL_PROTOCOL}\",\"turn_id\":\"turn-1\",\"acp_request_id\":\"{too_long}\"}}\n"
        );
        assert_eq!(line_kind(&bad), LineKind::BadWithdrawal);
        let extra = format!(
            "{{\"protocol\":\"{MANAGED_WITHDRAWAL_PROTOCOL}\",\"turn_id\":\"turn-1\",\"acp_request_id\":\"7\",\"x\":1}}\n"
        );
        assert_eq!(line_kind(&extra), LineKind::BadWithdrawal);
        tx.send(Frame::Line(bad)).unwrap();
        tx.send(Frame::Line(extra)).unwrap();
        // Neither lets the open card go, and neither is kept to be served.
        assert!(!channel.withdrawn(&turn(), "7"));
        tx.send(Frame::Line("{\"next\":1}\n".into())).unwrap();
        assert_eq!(channel.next_line().as_deref(), Some("{\"next\":1}\n"));
    }

    #[test]
    fn the_longest_request_id_a_request_may_carry_can_be_withdrawn() {
        let id = "7".repeat(luca_protocol::MAX_ACP_REQUEST_ID_BYTES);
        let line = withdrawal_line("turn-1", &id);
        assert!(matches!(line_kind(&line), LineKind::Withdrawal(_)));
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        tx.send(Frame::Line(line)).unwrap();
        assert!(channel.withdrawn(&turn(), &id));
    }

    #[test]
    fn a_new_request_means_the_open_one_was_let_go_and_is_served_next() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        tx.send(Frame::Line("{\"protocol\":\"next\"}\n".into()))
            .unwrap();
        assert!(channel.withdrawn(&turn(), "7"));
        assert_eq!(
            channel.next_line().as_deref(),
            Some("{\"protocol\":\"next\"}\n")
        );
    }

    #[test]
    fn a_closed_connection_lets_go_of_the_open_card() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        drop(tx);
        assert!(channel.withdrawn(&turn(), "7"));
        assert!(channel.is_closed());
        assert_eq!(channel.next_line(), None);
    }

    /// After a reply was written: only an exact withdrawal that came first
    /// counts. Nothing yet, the next request, or a close do not, and the next
    /// request is still served.
    #[test]
    fn after_a_reply_only_an_exact_withdrawal_that_came_first_counts() {
        let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
        let mut channel = RequestChannel::from_frames(rx);
        assert!(!channel.withdrew_before_reply(&turn(), "7"));
        // A withdrawal of another request does not count.
        tx.send(Frame::Line(withdrawal_line("turn-1", "8")))
            .unwrap();
        assert!(!channel.withdrew_before_reply(&turn(), "7"));
        // This request's own does.
        tx.send(Frame::Line(withdrawal_line("turn-1", "7")))
            .unwrap();
        assert!(channel.withdrew_before_reply(&turn(), "7"));

        // The next request: not a withdrawal of this one; held and served.
        tx.send(Frame::Line("{\"next\":1}\n".into())).unwrap();
        assert!(!channel.withdrew_before_reply(&turn(), "7"));
        assert_eq!(channel.next_line().as_deref(), Some("{\"next\":1}\n"));

        // A close does not count either, and is still seen.
        drop(tx);
        assert!(!channel.withdrew_before_reply(&turn(), "7"));
        assert!(channel.is_closed());
    }

    #[test]
    fn the_reader_thread_hands_over_lines_in_order_and_says_when_it_closes() {
        let (desktop, mut harness) = UnixStream::pair().unwrap();
        let mut channel = RequestChannel::spawn(desktop).unwrap();
        harness.write_all(b"{\"a\":1}\n").unwrap();
        harness
            .write_all(withdrawal_line("turn-1", "7").as_bytes())
            .unwrap();
        drop(harness);
        assert_eq!(channel.next_line().as_deref(), Some("{\"a\":1}\n"));
        assert!(matches!(
            line_kind(&channel.next_line().unwrap()),
            LineKind::Withdrawal(_)
        ));
        assert_eq!(channel.next_line(), None);
        assert!(channel.is_closed());
    }

    #[test]
    fn an_oversized_line_closes_the_connection() {
        let (desktop, mut harness) = UnixStream::pair().unwrap();
        let mut channel = RequestChannel::spawn(desktop).unwrap();
        let writer = std::thread::spawn(move || {
            let mut big = vec![b'x'; MAX_FRAME_BYTES + 10];
            big.push(b'\n');
            let _ = harness.write_all(&big);
        });
        assert_eq!(channel.next_line(), None);
        writer.join().unwrap();
    }
}
