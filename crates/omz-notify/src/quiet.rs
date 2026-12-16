use std::collections::BTreeMap;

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

/// `Ok` when both times are `HH:MM` and the zone is a known IANA name; else each wrong one is named in
/// `error.fields` as `quiet_hours.start`, `quiet_hours.end` or `quiet_hours.tz`.
pub(crate) fn check(quiet: &QuietHours) -> Result<()> {
    let time = "Use a time as HH:MM, such as 22:00";
    let fields: BTreeMap<String, String> = [
        ("quiet_hours.start", clock(&quiet.start).is_none(), time),
        ("quiet_hours.end", clock(&quiet.end).is_none(), time),
        (
            "quiet_hours.tz",
            TimeZone::get(&quiet.tz).is_err(),
            "Use a time zone such as Europe/Berlin",
        ),
    ]
    .into_iter()
    .filter(|(_, wrong, _)| *wrong)
    .map(|(field, _, message)| (field.to_owned(), message.to_owned()))
    .collect();
    if fields.is_empty() {
        return Ok(());
    }
    Err(Error::Invalid {
        code: "invalid_quiet_hours",
        message: "quiet hours need start and end as HH:MM and an IANA time zone".to_owned(),
        fields,
    })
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
            (window("22", "07:00", "UTC"), "quiet_hours.start"),
            (window("22:00", "7:00", "UTC"), "quiet_hours.end"),
            (window("25:00", "07:00", "UTC"), "quiet_hours.start"),
            (window("22:00", "07:60", "UTC"), "quiet_hours.end"),
            (window("22:00", "07:00", "Mars/Olympus"), "quiet_hours.tz"),
        ];
        for (quiet, field) in bad {
            let fields = check(&quiet).unwrap_err().body().error.fields;
            assert_eq!(fields.into_keys().collect::<Vec<_>>(), [field], "{quiet:?}");
            assert!(!active(&quiet, at("2026-12-10T23:00:00Z")), "{quiet:?}");
        }
        assert!(check(&window("22:00", "07:00", "Europe/Berlin")).is_ok());
    }
}
