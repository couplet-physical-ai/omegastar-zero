CREATE TABLE omz.expenses_categories (
    id uuid PRIMARY KEY,
    name text NOT NULL UNIQUE,
    reimbursable boolean NOT NULL DEFAULT true,
    limit_amount numeric(18,2),
    position integer NOT NULL DEFAULT 0
);

INSERT INTO omz.expenses_categories (id, name, position)
SELECT gen_random_uuid(), name, position
FROM (VALUES ('Travel', 0), ('Meals', 1), ('Lodging', 2), ('Transport', 3), ('Office supplies', 4),
             ('Software', 5), ('Training', 6), ('Other', 7)) AS defaults (name, position);

CREATE TABLE omz.expenses_items (
    id uuid PRIMARY KEY,
    person_id uuid NOT NULL,
    spent_on date NOT NULL,
    merchant text NOT NULL DEFAULT '',
    amount numeric(18,2) NOT NULL CHECK (amount >= 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    category text,
    purpose text NOT NULL DEFAULT '',
    payment_method text NOT NULL DEFAULT 'personal_card'
        CHECK (payment_method IN ('personal_card', 'company_card', 'cash', 'other')),
    notes text NOT NULL DEFAULT '',
    reimbursable boolean,
    status text NOT NULL CHECK (status IN ('to_reimburse', 'reimbursed', 'not_reimbursable')),
    reimbursed_at timestamptz,
    reimbursed_by uuid,
    payout_provider text,
    payout_reference text,
    read_fields text[] NOT NULL DEFAULT '{}',
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_items_person_idx ON omz.expenses_items (person_id, spent_on DESC);
CREATE INDEX expenses_items_spent_idx ON omz.expenses_items (spent_on DESC, id DESC);

CREATE TABLE omz.expenses_receipts (
    id uuid PRIMARY KEY,
    expense_id uuid NOT NULL REFERENCES omz.expenses_items (id) ON DELETE CASCADE,
    name text NOT NULL,
    content_type text NOT NULL,
    size integer NOT NULL,
    bytes bytea NOT NULL,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_receipts_expense_idx ON omz.expenses_receipts (expense_id);
