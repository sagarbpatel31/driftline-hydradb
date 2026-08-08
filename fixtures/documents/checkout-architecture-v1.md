# Checkout Architecture v1

Status: archived guidance

Last reviewed: 2024-02-03

Owner: Payments Platform (archived)

## Section 4 — Payment lifecycle

Reserve a PaymentIntent from the cart subtotal as early as possible. Tax and discount enrichment may run afterward because downstream confirmation reconciles the final amount.

> This page predates `vat-service` v3 and `quote_version`.

This guidance was later superseded by ADR-027.
