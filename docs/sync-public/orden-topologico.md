# Orden topologico de tablas compartidas

Orden calculado desde las FK de desarrollo, padres antes que hijas. No se detectaron ciclos: **si**.

## Orden
1. admin_generated_reports
2. admin_users
3. business_types
4. email_templates
5. fiscal_config
6. idon_news
7. modules
8. platform_einvoice_config
9. platform_settings
10. refresh_tokens
11. roles
12. users
13. whatsapp_templates
14. businesses
15. features
16. module_versions
17. business_owners
18. business_users
19. business_modules
20. subscriptions
21. business_features
22. business_registration_requests
23. subscription_line_items
24. billing_history
25. payments
26. payphone_payment_links
27. business_registration_request_modules
28. business_registration_request_features
29. platform_einvoices

La carga omite subscriptions y subscription_line_items porque sus triggers insertarian en la tabla exclusiva de desarrollo subscription_change_history; dependientes de subscriptions quedan documentados en insert-resumen.csv.
