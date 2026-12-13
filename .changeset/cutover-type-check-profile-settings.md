---
"chkit": patch
---

On ClickHouse 24.9 to 26.1, the first statement of a newly generated cutover now accepts a valid table when your profile enables `input_format_force_null_for_omitted_fields` or `data_type_default_nullable`.
