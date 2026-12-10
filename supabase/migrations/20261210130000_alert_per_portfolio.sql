-- M6c: one alert per user per portfolio (spec §5.13: "per portfolio: turn an
-- alert on"). The app's PUT /api/v1/alerts/:portfolioId looks the row up and
-- then inserts or updates it; without this, two tabs saving at once could
-- create two rows, and the daily check would email twice.
create unique index alert_checks_user_portfolio_key on public.alert_checks (user_id, portfolio_id);
