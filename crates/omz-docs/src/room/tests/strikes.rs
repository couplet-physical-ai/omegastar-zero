//! The refusal loop bound: only refused updates are strikes, a hold never grows from being asked about, the level
//! decays, the table is capped; and against the shipped client's 200 ms retry, one decode per minute in steady state.
#![expect(
    clippy::as_conversions,
    clippy::unchecked_time_subtraction,
    reason = "test module ported verbatim from Folio's room tests"
)]

use std::time::{Duration, Instant};

use crate::room::depth::strikes::{CAP, DECAY, Strikes, hold};
use uuid::Uuid;

const TICK: Duration = Duration::from_millis(200);

/// A tab that retries every 200 ms (y-websocket after a synced open) for `run`: (decodes, upgrades held off).
fn hammer(
    s: &mut Strikes,
    room: Uuid,
    who: Uuid,
    start: Instant,
    run: Duration,
) -> (Vec<Duration>, u32) {
    let (mut decodes, mut held, mut t) = (Vec::new(), 0, Duration::ZERO);
    while t < run {
        if s.held(room, who, start + t).is_some() {
            held += 1;
        } else {
            decodes.push(t);
            s.strike(room, who, start + t);
        }
        t += TICK;
    }
    (decodes, held)
}

#[test]
fn holds_climb_5_10_20_40_then_60_seconds() {
    let got: Vec<u64> = (1..=7).map(|l| hold(l).as_secs()).collect();
    assert_eq!(got, [5, 10, 20, 40, 60, 60, 60]);
}

#[test]
fn the_shipped_retry_loop_costs_one_decode_per_minute() {
    let (mut s, room, who, start) = (
        Strikes::new(CAP),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Instant::now(),
    );
    let (decodes, held) = hammer(&mut s, room, who, start, Duration::from_secs(3600));
    let first_minute = decodes.iter().filter(|t| t.as_secs() < 60).count();
    assert_eq!(
        first_minute, 6,
        "3 strikes, then after the 5, 10 and 20 s holds: {decodes:?}"
    );
    let steady: Vec<u64> = decodes
        .windows(2)
        .skip(8)
        .map(|w| (w[1] - w[0]).as_secs())
        .collect();
    assert!(
        steady.iter().all(|gap| *gap == 60),
        "one decode per 60 s once the level tops out: {steady:?}"
    );
    assert_eq!(
        decodes.len(),
        65,
        "an hour of hammering: 65 decodes instead of 18,000"
    );
    assert!(held > 17_000, "everything else is a cheap 429: {held}");
}

#[test]
fn asking_about_a_hold_never_extends_it() {
    let (mut s, room, who, start) = (
        Strikes::new(CAP),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Instant::now(),
    );
    for i in 0..3 {
        s.strike(room, who, start + TICK * i);
    }
    let lifted = start + TICK * 2 + hold(1);
    for i in 0..1000 {
        let polite = start + TICK * 3 + Duration::from_millis(i);
        assert!(s.held(room, who, polite).is_some());
    }
    assert_eq!(
        s.held(room, who, lifted),
        None,
        "the hold ends on time however often the upgrade was refused"
    );
}

#[test]
fn the_level_decays_after_ten_quiet_minutes() {
    let (mut s, room, who, start) = (
        Strikes::new(CAP),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Instant::now(),
    );
    drop(hammer(&mut s, room, who, start, Duration::from_secs(600)));
    let quiet = start + Duration::from_secs(600) + DECAY;
    s.strike(room, who, quiet);
    assert_eq!(
        s.held(room, who, quiet),
        None,
        "after a quiet spell one refusal is no hold"
    );
    s.strike(room, who, quiet + TICK);
    s.strike(room, who, quiet + TICK * 2);
    assert_eq!(
        s.held(room, who, quiet + TICK * 2),
        Some(hold(1)),
        "and the ladder starts again at 5 s"
    );
}

#[test]
fn another_person_or_another_room_is_never_held() {
    let (mut s, room, start) = (Strikes::new(CAP), Uuid::now_v7(), Instant::now());
    let (alice, bob) = (Uuid::now_v7(), Uuid::now_v7());
    drop(hammer(&mut s, room, alice, start, Duration::from_secs(120)));
    let now = start + Duration::from_secs(120);
    assert!(s.held(room, alice, now).is_some());
    assert_eq!(s.held(room, bob, now), None, "a second person in the room");
    assert_eq!(
        s.held(Uuid::now_v7(), alice, now),
        None,
        "the same person in another room"
    );
}

#[test]
fn the_table_is_capped_quiet_entries_first_then_the_longest_quiet() {
    let (cap, start) = (100, Instant::now());
    let mut s = Strikes::new(cap);
    let held_room = Uuid::now_v7();
    let held = Uuid::now_v7();
    for i in 0..3 {
        s.strike(held_room, held, start + TICK * i);
    }
    let rooms: Vec<Uuid> = (0..10 * cap).map(|_| Uuid::now_v7()).collect();
    for (i, room) in rooms.iter().enumerate() {
        s.strike(
            *room,
            Uuid::now_v7(),
            start + Duration::from_millis(i as u64),
        );
        assert!(s.len() <= cap, "never past the cap: {}", s.len());
    }
    assert_eq!(s.len(), cap);
    let late = start + DECAY + Duration::from_secs(1);
    for room in rooms.iter().take(cap) {
        s.strike(*room, Uuid::now_v7(), late);
    }
    assert_eq!(s.len(), cap, "quiet entries made room");
}
