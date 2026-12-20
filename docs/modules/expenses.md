# Expenses

Expenses keeps track of what people spend and what the company owes back. Each expense has a date, a merchant, an amount in a currency, a category, a purpose, how it was paid and any number of receipts. Admins mark expenses reimbursed, set optional policies and import or export CSV. People use the Expenses page, and agents MCP and `omzero expenses`.

The module is on by default. There is no engine to install: expenses and their receipts are rows in the server's own PostgreSQL, in the `omz` schema, and go with the server's backup.

## Adding expenses

There are two ways to add an expense on the Expenses tab.

- Drop receipts: drop PDFs or photos on the drop zone, or pick them. Each file becomes a new expense with the receipt attached. When receipt reading is on (below), the date, merchant, amount, currency, category and purpose are filled in from the receipt. The fields it filled are marked so you can check them. Without reading, the expense starts empty and you fill it in.
- Add manually: type the fields, then attach receipts if there are any.

Only the amount is required. The date defaults to today, the currency to the workspace currency and the person to the caller. The payment method is one of `personal_card`, `company_card`, `cash` and `other`.

Every expense the API returns carries `person_name`, the name of `person_id` from the people directory, or `null` when that person is not in it.

Receipts are PDF, JPEG, PNG, WebP or HEIC files up to 20 MiB each. The server checks the type from the file's contents, not from what the client says. A file over the limit answers `413 receipt_too_large`, and any other type `415 receipt_type`. HEIC and HEIF photos are converted to JPEG in the browser when it can (Safari and iOS); otherwise they are stored as uploaded and are not read.

## Reading receipts

Reading a receipt is optional and off unless an admin sets a key. It needs an Anthropic API key, which an admin sets under Settings on the Expenses page:

```sh
omzero expenses reading set --data '{"api_key": "your-anthropic-api-key"}'
omzero expenses reading test --data '{}'      # {"ok": true, "models": [...]}
omzero expenses reading get                   # {"api_key_set": true, "model": "...", "base_url": null}
```

- The key is write-only. It is stored sealed (AES-256-GCM) in OMZ's settings table, and it is never returned, logged or exported. `omzero expenses reading get` only says whether a key is set. Send `"api_key": null` to remove it.
- The model is the newest Haiku the key can use by default. `omzero expenses reading models` lists what the key sees, and `omzero expenses reading set --data '{"model": "..."}'` picks another.
- The API base URL is empty by default, which means Anthropic's own endpoint. Set `base_url` to send the requests to a company proxy or gateway instead, for example `https://llm.example.com`.

Receipts leave the server only when reading is on. What is sent: the receipt file itself (the PDF or the image) and the list of category names. With them goes an instruction to read the date, merchant, amount, currency, category and purpose. Nothing else leaves the server: no names, emails, notes or other expenses. The answer is only used to fill fields, and reading a receipt never saves anything by itself.

Nothing blocks without it. With no key, reading answers `reading_off`, receipts still attach and expenses are still typed by hand. If Anthropic cannot be reached or cannot read the file, the answer is `reading_failed` or `reading_unsupported` and the expense is added empty.

## Policies

Policies are all optional and they only label expenses. They never block saving, editing or reimbursing. Admins set them on the Policies tab, or with `omzero expenses policy set`:

- Currency: the workspace currency, `USD` until changed, used when an expense has none.
- Receipt required above: an amount over which an expense without a receipt is labelled `needs_receipt`. Empty means never.
- Categories: a name, whether the category is reimbursable, and an optional limit. An amount over the limit is labelled `over_limit`. New servers start with Travel, Meals, Lodging, Transport, Office supplies, Software, Training and Other, all reimbursable with no limit. Replacing the list does not change existing expenses, which keep their category name.

Every expense answers `labels`: `reimbursable` (the expense's own choice, else its category's, else true), `over_limit` and `needs_receipt`. A new expense starts as `to_reimburse` when it is reimbursable and `not_reimbursable` when it is not.

```sh
omzero expenses policy set --data '{"currency": "USD", "receipt_required_above": "25.00", "categories": [{"name": "Meals", "reimbursable": true, "limit": "75.00"}, {"name": "Software", "reimbursable": true, "limit": null}]}'
```

## CSV import and export

Export writes the expenses that match the list filters (person, category, status and month) as CSV. The browser downloads it from `/api/v1/expenses/export.csv`, and agents get the same text as JSON from `expenses.export`. Import takes CSV text and adds one expense for each row. `import-template` answers the header row and one example row.

The columns, in order:

| Column | Meaning |
|--------|---------|
| `date` | The day it was spent, `YYYY-MM-DD`. |
| `person_email` | Who spent it. Blank means the caller. |
| `merchant` | Where it was spent. |
| `amount` | A decimal with at most two places, zero or more. |
| `currency` | Three letter code such as `USD`. |
| `category` | A category name. |
| `purpose` | What it was for. |
| `payment_method` | `personal_card`, `company_card`, `cash` or `other`. |
| `notes` | Free text. |
| `reimbursable` | `true` or `false`; blank follows the category. |
| `status` | `to_reimburse`, `reimbursed` or `not_reimbursable`. |
| `reimbursed_at` | When it was paid back, an ISO date or time. |
| `reference` | The payout reference, such as a transfer number. |

```csv
date,person_email,merchant,amount,currency,category,purpose,payment_method,notes,reimbursable,status,reimbursed_at,reference
2026-03-14,ada@example.com,Example Cafe,18.40,USD,Meals,Team lunch,personal_card,,,,,
```

Import answers `{"created": n, "errors": [{"row", "field", "code"}]}`. Rows that are fine are added and the wrong ones are listed by row and field, so a file can be fixed and sent again for the failed rows. Importing for other people needs `expenses:admin`.

## Reimbursements

An expense in `to_reimburse` waits for payment. An admin pays it back outside the app and then marks it reimbursed, with a reference such as a transfer number.

Marking it reimbursed sets `reimbursed_at`, `reimbursed_by`, `payout_provider` and `payout_reference`. Unreimburse puts it back to `to_reimburse`.

The only payout provider today is `manual`: OMZ records that the money was paid and does not move any. The payout fields are plain columns, so a bank provider can be added later without changing the schema.

```sh
omzero expenses reimburse 0198f2c4-... --data '{"provider": "manual", "reference": "TRF-1042"}'
omzero expenses unreimburse 0198f2c4-...
```

## Permissions

| Permission | Allows |
|------------|--------|
| `expenses:read` | Your own expenses, the ones you created for others, and their receipts and totals. |
| `expenses:write` | Add, edit and delete your own expenses, attach and remove receipts, read receipts, import and export your own. |
| `expenses:admin` | Every person's expenses, marking and unmarking reimbursed, changing an expense's status, policies and receipt reading settings. |

The built-in `member` role holds `expenses:read` and `expenses:write`, and `admin` everything. Someone without admin who asks for another person's expense gets `404 not_found`.

## API operations

All under `/api/v1/expenses`:

| Operation | What it does |
|-----------|--------------|
| `expenses.list` | List with filters `person`, `category`, `status`, `month`, plus page `limit` and `cursor`. Answers `totals` by currency over the whole filter. |
| `expenses.create`, `expenses.get`, `expenses.update`, `expenses.delete` | One expense. |
| `expenses.receipts.add`, `expenses.receipts.download`, `expenses.receipts.delete` | Receipts of an expense. A file goes up as base64. |
| `expenses.receipts.read`, `expenses.receipts.read_stored` | Read a receipt that is not saved, or a stored one. Nothing is saved. |
| `expenses.reimburse`, `expenses.unreimburse` | Mark paid back or put back (admin). |
| `expenses.policy.get`, `expenses.policy.set` | Currency, receipt threshold and categories (set is admin). |
| `expenses.export`, `expenses.export_csv` | CSV as JSON, or as a download. |
| `expenses.import_template`, `expenses.import` | The CSV template, and adding rows. |
| `expenses.reading.get`, `expenses.reading.set`, `expenses.reading.test`, `expenses.reading.models` | Receipt reading settings (admin). |

Amounts are decimal strings such as `"12.34"` in answers, and requests take a string or a number.

## For agents

Every Expenses operation is an MCP tool and a command: `expenses_create`, `expenses_receipts_add`, `expenses_import` and so on, and `omzero expenses create`, `omzero expenses receipts add` and so on. Names come from the operation ids in `/api/openapi.json`; see [MCP](../agents/mcp.md#expenses) and the [CLI](../agents/cli.md#expenses).

```sh
omzero expenses create --data '{"merchant": "Example Cafe", "amount": "18.40", "currency": "USD", "category": "Meals"}'
omzero expenses receipts add <id> --data '{"name": "receipt.pdf", "data": "JVBERi0x..."}'
omzero expenses list --month 2026-03 --status to_reimburse
omzero expenses export --month 2026-03
omzero expenses import --data '{"csv": "date,person_email,merchant,amount,currency\n2026-03-14,,Example Cafe,18.40,USD"}'
```
