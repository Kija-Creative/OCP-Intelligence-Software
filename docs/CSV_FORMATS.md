# CSV import formats

For data the Arketa API cannot provide (for example an authorised **attendance report** export), import CSV files in these templates. UTF-8, header row required, RFC 4180 quoting, max 20 MB / 200,000 rows. Dates are ISO 8601 with offset (`2026-03-12T14:00:00-05:00`). Money is integer cents. Rows that fail validation are reported with their row number and are not imported silently or partially hidden. Identifiers must be stable: re-importing the same file never duplicates data.

| File | Required columns | Optional columns |
|---|---|---|
| locations | `external_id`, `name` | `timezone` |
| rooms | `external_id`, `location_external_id`, `name` | `capacity` |
| clients | `external_id`, `first_name` | `last_name`, `email`, `phone`, `joined_at`, `preferred_location_external_id` |
| classes | `external_id`, `location_external_id`, `starts_at`, `ends_at`, `capacity`, `status` (`scheduled`/`canceled`/`completed`) | `room_external_id`, `class_type_external_id`, `class_type_name`, `instructor_external_id`, `instructor_name`, `bookable_capacity`, `booking_url` (https only), `waitlist_count` |
| reservations | `external_id`, `class_external_id`, `client_external_id`, `status` (`confirmed`/`canceled`/`late_canceled`/`waitlisted`), `booked_at` | `canceled_at`, `channel`, `payment_type` (`unlimited`/`class_pack`/`intro_offer`/`drop_in`/`other`), `attendance_status` (`checked_in`/`no_show`), `attendance_at`, `attendance_verified` (`true`/`false`) |
| purchases | `external_id`, `purchased_at`, `kind` (`drop_in`/`class_pack`/`intro_offer`/`membership`/`retail`/`gift_card`/`other`), `amount_cents` | `client_external_id`, `location_external_id`, `description`, `refunded_cents`, `class_credits` |
| memberships | `external_id`, `client_external_id`, `type` (`unlimited`/`class_pack`/`intro_offer`/`drop_in`/`none`/`other`), `status` (`active`/`frozen`/`canceled`/`expired`/`none`) | `plan_name`, `started_at`, `ends_at`, `credits_remaining`, `price_cents` |

Import order: locations → rooms → clients → classes → reservations → memberships → purchases. Attendance is only credited toward loyalty when `attendance_verified` is `true` (an unmarked row is treated as unverified). Import never changes consent, exclusions or loyalty data.
