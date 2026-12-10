use axum::http::StatusCode;
use jiff::Timestamp;
use jiff::civil::Time;
use jiff::tz::TimeZone;
use omz_core::{Error, Result};

use crate::model::QuietHours;

fn clock(text: &str) -> Option<Time> {
    let (hour, minute) = text.split_once(':')?;
    if hour.len() != 2 || minute.len() != 2 {
        return None;
    }
    Time::new(hour.parse().ok()?, minute.parse().ok()?, 0, 0).ok()
}

/// `Ok` when both times are `HH:MM` and the zone is a known IANA name.
pub(crate) fn check(quiet: &QuietHours) -> Result<()> {
    let valid = clock(&quiet.start).is_some()
        && clock(&quiet.end).is_some()
        && TimeZone::get(&quiet.tz).is_ok();
    if valid {
        Ok(())
    } else {
        Err(Error::Domain {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_quiet_hours",
            message: "quiet hours need start and end as HH:MM and an IANA time zone".to_owned(),
            hint: "Send for example {\"start\":\"22:00\",\"end\":\"07:00\",\"tz\":\"Europe/Berlin\"}.",
        })
    }
}

/// Whether `now` falls inside the quiet window, read in the window's own time zone.
/// A window whose end is before its start runs over midnight; equal times make no window.
pub(crate) fn active(quiet: &QuietHours, now: Timestamp) -> bool {
    let (Some(start), Some(end), Ok(tz)) = (
        clock(&quiet.start),
        clock(&quiet.end),
        TimeZone::get(&quiet.tz),
    ) else {
        return false;
    };
    let time = now.to_zoned_datetime(tz).time();
    if start <= end {
        start <= time && time < end
    } else {
        time >= start || time < end
    }
}

#[cfg(test)]
mod tests {
    use jiff::Timestamp;

    use super::{active, check};
    use crate::model::QuietHours;

    fn window(start: &str, end: &str, tz: &str) -> QuietHours {
        QuietHours {
            start: start.into(),
            end: end.into(),
            tz: tz.into(),
        }
    }

    fn at(text: &str) -> Timestamp {
        text.parse().unwrap()
    }

    #[test]
    fn overnight_windows_are_read_in_their_own_zone() {
        let night = window("22:00", "07:00", "America/New_York");
        let cases = [
            ("2026-12-10T03:30:00Z", true),
            ("2026-12-10T02:59:00Z", false),
            ("2026-12-10T03:00:00Z", true),
            ("2026-12-10T11:59:00Z", true),
            ("2026-12-10T12:00:00Z", false),
            ("2026-12-10T17:00:00Z", false),
        ];
        for (now, quiet) in cases {
            assert_eq!(active(&night, at(now)), quiet, "{now}");
        }
    }

    #[test]
    fn daytime_windows_include_the_start_and_exclude_the_end() {
        let lunch = window("12:00", "13:00", "UTC");
        let cases = [
            ("2026-12-10T11:59:00Z", false),
            ("2026-12-10T12:00:00Z", true),
            ("2026-12-10T12:59:00Z", true),
            ("2026-12-10T13:00:00Z", false),
        ];
        for (now, quiet) in cases {
            assert_eq!(active(&lunch, at(now)), quiet, "{now}");
        }
        assert!(!active(
            &window("09:00", "09:00", "UTC"),
            at("2026-12-10T09:00:00Z")
        ));
    }

    #[test]
    fn malformed_windows_are_refused_and_never_silence() {
        let bad = [
            window("22", "07:00", "UTC"),
            window("22:00", "7:00", "UTC"),
            window("25:00", "07:00", "UTC"),
            window("22:00", "07:60", "UTC"),
            window("22:00", "07:00", "Mars/Olympus"),
        ];
        for quiet in bad {
            assert!(check(&quiet).is_err(), "{quiet:?}");
            assert!(!active(&quiet, at("2026-12-10T23:00:00Z")), "{quiet:?}");
        }
        assert!(check(&window("22:00", "07:00", "Europe/Berlin")).is_ok());
    }
}
