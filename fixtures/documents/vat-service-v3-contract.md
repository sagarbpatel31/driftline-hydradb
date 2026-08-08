# vat-service v3 response contract

Owner: Tax Platform

API version: 3

`quoteVat(cart)` returns `net_total`, `tax_total`, `gross_total`, and `quote_version`.

`gross_total` can differ from the submitted cart subtotal for VAT-inclusive regions. Consumers must treat `gross_total` as authoritative and must not confirm an authorization created against a prior `quote_version`.
