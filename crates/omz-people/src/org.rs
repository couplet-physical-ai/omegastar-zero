use std::collections::HashMap;

use uuid::Uuid;

use crate::model::{OrgNode, Person};

pub(crate) fn build_org_chart(people: Vec<Person>) -> Vec<OrgNode> {
    let mut by_id: HashMap<Uuid, Person> = people
        .into_iter()
        .map(|person| (person.id, person))
        .collect();
    let mut children: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    let mut roots: Vec<Uuid> = by_id
        .values()
        .filter(|person| person.manager_id.is_none_or(|id| !by_id.contains_key(&id)))
        .map(|person| person.id)
        .collect();
    roots.sort_unstable();
    for person in by_id.values() {
        if let Some(manager_id) = person.manager_id.filter(|id| by_id.contains_key(id)) {
            children.entry(manager_id).or_default().push(person.id);
        }
    }
    for reports in children.values_mut() {
        reports.sort_unstable();
    }
    let mut chart: Vec<OrgNode> = roots
        .into_iter()
        .filter_map(|id| build_node(id, &mut by_id, &mut children))
        .collect();
    let mut cycle_roots: Vec<Uuid> = by_id.keys().copied().collect();
    cycle_roots.sort_unstable();
    chart.extend(
        cycle_roots
            .into_iter()
            .filter_map(|id| build_node(id, &mut by_id, &mut children)),
    );
    chart
}

fn build_node(
    id: Uuid,
    people: &mut HashMap<Uuid, Person>,
    children: &mut HashMap<Uuid, Vec<Uuid>>,
) -> Option<OrgNode> {
    let person = people.remove(&id)?;
    let reports = children
        .remove(&id)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|child| build_node(child, people, children))
        .collect();
    Some(OrgNode { person, reports })
}

#[cfg(test)]
mod tests {
    use std::iter;

    use chrono::Utc;
    use uuid::Uuid;

    use super::build_org_chart;
    use crate::model::Person;

    fn person(id: Uuid, name: &str, manager_id: Option<Uuid>) -> Person {
        Person {
            id,
            email: format!("{name}@example.org"),
            secondary_emails: Vec::new(),
            name: name.to_owned(),
            title: None,
            department_id: None,
            team_ids: Vec::new(),
            manager_id,
            phone: None,
            location: None,
            timezone: None,
            pronouns: None,
            bio: None,
            status_text: None,
            status_emoji: None,
            start_date: None,
            provisioning_status: "ready".to_owned(),
            active: true,
            joined_at: Some(Utc::now()),
            invite: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn reports_are_nested_under_the_manager_even_when_the_report_id_sorts_first() {
        let report_id = Uuid::from_u128(1);
        let manager_id = Uuid::from_u128(2);
        let chart = build_org_chart(vec![
            person(report_id, "Report", Some(manager_id)),
            person(manager_id, "Manager", None),
        ]);
        assert_eq!(chart.len(), 1);
        assert_eq!(chart[0].person.id, manager_id);
        assert_eq!(chart[0].reports.len(), 1);
        assert_eq!(chart[0].reports[0].person.id, report_id);
    }

    #[test]
    fn missing_managers_and_cycles_remain_visible() {
        let missing_manager_id = Uuid::from_u128(10);
        let first_id = Uuid::from_u128(11);
        let second_id = Uuid::from_u128(12);
        let chart = build_org_chart(vec![
            person(first_id, "First", Some(second_id)),
            person(second_id, "Second", Some(first_id)),
            person(Uuid::from_u128(13), "Orphan", Some(missing_manager_id)),
        ]);
        let visible: Vec<Uuid> = chart
            .iter()
            .flat_map(|root| {
                iter::once(root.person.id).chain(root.reports.iter().map(|report| report.person.id))
            })
            .collect();
        assert_eq!(visible.len(), 3);
        assert!(visible.contains(&first_id));
        assert!(visible.contains(&second_id));
        assert!(visible.contains(&Uuid::from_u128(13)));
    }
}
