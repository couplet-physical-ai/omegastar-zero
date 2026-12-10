use utoipa::openapi::OpenApi;

use crate::spec;

fn operation_ids(doc: &OpenApi) -> Vec<String> {
    doc.paths
        .paths
        .values()
        .flat_map(|path| {
            [
                path.get.as_ref(),
                path.post.as_ref(),
                path.put.as_ref(),
                path.delete.as_ref(),
            ]
        })
        .flatten()
        .filter_map(|operation| operation.operation_id.clone())
        .collect()
}

#[test]
fn every_operation_is_described_for_agents() {
    let mut ids = operation_ids(&(spec().openapi)());
    ids.sort();
    assert_eq!(
        ids,
        [
            "notify.apns_clear",
            "notify.apns_get",
            "notify.apns_set",
            "notify.device_list",
            "notify.device_register",
            "notify.device_remove",
            "notify.events",
            "notify.inbox",
            "notify.inbox_read",
            "notify.preferences_get",
            "notify.preferences_set",
            "notify.test",
        ]
    );
}
