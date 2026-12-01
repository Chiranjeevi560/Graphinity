-- What the independent review of payments and affiliate links found (both still switched off): a purpose is offered
-- only while it runs; click tokens need the reader's yes in the database too, and are capped; a program can always be
-- stopped; a suspended business can't be charged; and deleting an account unlinks its business's payments.

-- Affiliate measuring is put to people only while affiliate links run.
CREATE OR REPLACE FUNCTION app.consent_offered(category text) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (category NOT LIKE 'ads\_%' OR app.flag_on('ads'))
    AND (category <> 'ads_partner_cohorts' OR app.flag_on('ads_partner_push'))
    AND (category <> 'affiliate_optimization' OR app.flag_on('affiliates'))
$$;

-- The only way to make a click token. At most 1,000 per link per day: each is a row kept 90 days.
CREATE OR REPLACE FUNCTION app.issue_affiliate_click(in_link bigint, viewer uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  made uuid;
BEGIN
  IF NOT app.is_system() THEN
    RAISE EXCEPTION 'only the server issues click tokens' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF viewer IS NULL OR NOT app.flag_on('affiliates') THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM app.user_consent_settings s
                 WHERE s.user_id = viewer AND s.category = 'affiliate_optimization' AND s.enabled) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM app.affiliate_links l JOIN app.affiliate_programs p ON p.id = l.program_id
                 WHERE l.id = in_link AND p.active AND p.click_param IS NOT NULL) THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('graphinity.affiliate-click'), hashtext(in_link::text));
  IF (SELECT count(*) FROM app.affiliate_click_tokens t WHERE t.link_id = in_link AND t.created_on = current_date) >= 1000 THEN
    RETURN NULL;
  END IF;
  INSERT INTO app.affiliate_click_tokens (link_id) VALUES (in_link) RETURNING token INTO made;
  RETURN made;
END
$$;
REVOKE ALL ON FUNCTION app.issue_affiliate_click(bigint, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_affiliate_click(bigint, uuid) TO app_api;
REVOKE INSERT ON app.affiliate_click_tokens FROM app_api;
REVOKE INSERT (link_id) ON app.affiliate_click_tokens FROM app_api;
CREATE INDEX IF NOT EXISTS affiliate_click_tokens_link ON app.affiliate_click_tokens (link_id, created_on);

-- Stopping a program is always possible, whatever the switch says.
DROP POLICY IF EXISTS affiliate_programs_stop ON app.affiliate_programs;
CREATE POLICY affiliate_programs_stop ON app.affiliate_programs FOR UPDATE TO app_api
  USING (app.is_owner()) WITH CHECK (app.is_owner() AND NOT active);

-- Sales are kept 13 months, as the consent text promises.
GRANT DELETE ON app.affiliate_conversions TO app_api;
CREATE INDEX IF NOT EXISTS affiliate_conversions_age ON app.affiliate_conversions (reported_at);

-- Who may ask for a payment link now, and at most five open ones: each is a permanent row.
CREATE OR REPLACE FUNCTION app.payments_may_ask() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF app.is_blocked() THEN
    RAISE EXCEPTION 'a blocked account can''t pay' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.purpose = 'ad_credit' THEN
    IF NOT app.flag_on('ads') OR NOT EXISTS (
      SELECT 1 FROM app.ad_advertisers a WHERE a.id = NEW.advertiser_id AND a.status = 'active') THEN
      RAISE EXCEPTION 'this business can''t buy ad credit now' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('graphinity.payments'), hashtext(NEW.advertiser_id::text));
    IF (SELECT count(*) FROM app.payments p WHERE p.advertiser_id = NEW.advertiser_id
        AND p.status IN ('creating', 'created', 'partially_paid') AND p.created_at > clock_timestamp() - interval '7 days') >= 5 THEN
      RAISE EXCEPTION 'at most five open payments' USING ERRCODE = 'check_violation';
    END IF;
    -- Failed asks too: each is a permanent row, and Razorpay may still make a link after our timeout.
    IF (SELECT count(*) FROM app.payments p WHERE p.advertiser_id = NEW.advertiser_id
        AND p.created_at > clock_timestamp() - interval '1 day') >= 20 THEN
      RAISE EXCEPTION 'at most twenty payments a day' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.payments_may_ask() FROM PUBLIC;
DROP TRIGGER IF EXISTS payments_may_ask ON app.payments;
CREATE TRIGGER payments_may_ask BEFORE INSERT ON app.payments FOR EACH ROW EXECUTE FUNCTION app.payments_may_ask();

-- The last owner of a business leaving (an account deleted, above all) unlinks its payments: the record of money
-- stays for tax law, with no business name, and no page of Razorpay's to open.
CREATE OR REPLACE FUNCTION app.payments_unlink_ownerless() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Two last owners leaving at once must not each see the other.
  PERFORM 1 FROM app.ad_advertisers a WHERE a.id = OLD.advertiser_id FOR UPDATE;
  IF OLD.role = 'owner' AND NOT EXISTS (
    SELECT 1 FROM app.ad_advertiser_members m WHERE m.advertiser_id = OLD.advertiser_id AND m.role = 'owner') THEN
    UPDATE app.payments SET advertiser_id = NULL, link_url = NULL WHERE advertiser_id = OLD.advertiser_id;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.payments_unlink_ownerless() FROM PUBLIC;
DROP TRIGGER IF EXISTS payments_unlink_ownerless ON app.ad_advertiser_members;
CREATE TRIGGER payments_unlink_ownerless AFTER DELETE ON app.ad_advertiser_members
  FOR EACH ROW EXECUTE FUNCTION app.payments_unlink_ownerless();

UPDATE app.schema_meta SET version = 89, applied_at = now();
