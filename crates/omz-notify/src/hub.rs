use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use tokio::sync::broadcast::{self, Receiver, Sender};
use uuid::Uuid;

use crate::model::InboxItem;

const BUFFER: usize = 64;

/// What the live stream tells a person's open apps.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Live {
    Notification(Box<InboxItem>),
    Unread(i64),
}

static CHANNELS: LazyLock<Mutex<HashMap<Uuid, Sender<Live>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn channels() -> MutexGuard<'static, HashMap<Uuid, Sender<Live>>> {
    CHANNELS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Starts receiving what is published for `person` from now on.
pub(crate) fn subscribe(person: Uuid) -> Receiver<Live> {
    channels()
        .entry(person)
        .or_insert_with(|| broadcast::channel(BUFFER).0)
        .subscribe()
}

/// Hands `event` to every open stream of `person`; forgets the channel once nobody listens.
pub(crate) fn publish(person: Uuid, event: Live) {
    let mut channels = channels();
    let unheard = channels
        .get(&person)
        .is_some_and(|sender| sender.send(event).is_err());
    if unheard {
        channels.remove(&person);
    }
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Live, channels, publish, subscribe};

    #[tokio::test]
    async fn events_reach_only_the_person_they_are_for() {
        let ada = Uuid::now_v7();
        let mara = Uuid::now_v7();
        let mut ada_stream = subscribe(ada);
        let mut mara_stream = subscribe(mara);
        publish(ada, Live::Unread(2));
        assert_eq!(ada_stream.recv().await.unwrap(), Live::Unread(2));
        assert!(mara_stream.try_recv().is_err());
    }

    #[test]
    fn a_channel_nobody_listens_to_is_dropped() {
        let person = Uuid::now_v7();
        drop(subscribe(person));
        assert!(channels().contains_key(&person));
        publish(person, Live::Unread(1));
        assert!(!channels().contains_key(&person));
        publish(Uuid::now_v7(), Live::Unread(1));
    }
}
