# Comparacion de tablas publicas

- Produccion: **33** tablas base; desarrollo: **30**.
- Compartidas: **29**.
- Solo produccion (no creadas): password_resets, template_features, template_modules, templates.
- Solo desarrollo (preservada): subscription_change_history.
- Excluidas de sincronizacion: public.modules y public.features.
- No se ejecuto DDL en ninguna base.

## Filas en produccion y desarrollo

| Tabla | Prod | Dev despues |
|---|---:|---:|
| admin_generated_reports | 1 | 1 |
| admin_users | 2 | 3 |
| billing_history | 8 | 1 |
| business_features | 171 | 268 |
| business_modules | 58 | 73 |
| business_owners | 7 | 6 |
| business_registration_request_features | 71 | 71 |
| business_registration_request_modules | 25 | 25 |
| business_registration_requests | 7 | 8 |
| business_types | 10 | 10 |
| business_users | 7 | 8 |
| businesses | 7 | 9 |
| email_templates | 15 | 15 |
| features | 150 | 157 |
| fiscal_config | 1 | 2 |
| idon_news | 7 | 7 |
| module_versions | 0 | 0 |
| modules | 23 | 24 |
| password_resets | 4 | — |
| payments | 1 | 1 |
| payphone_payment_links | 5 | 0 |
| platform_einvoice_config | 1 | 1 |
| platform_einvoices | 6 | 3 |
| platform_settings | 4 | 4 |
| refresh_tokens | 15 | 29 |
| roles | 3 | 8 |
| subscription_change_history | — | 116 |
| subscription_line_items | 47 | 15 |
| subscriptions | 7 | 1 |
| template_features | 0 | — |
| template_modules | 0 | — |
| templates | 0 | — |
| users | 7 | 9 |
| whatsapp_templates | 5 | 5 |
