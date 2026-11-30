# The database

40 tables, generated from `supabase/database.types.ts`.

Read this before guessing a table or column name. The SQL read tool is scoped to the
calling tenant by row-level security, so these are the shapes you will actually see.

## Columns that hold JSON

- `properties.configurations` — JSON. `configurations.tags` is an ARRAY OF THE INTERNAL PROJECT NAMES ("Gulnaar Serene", "Gulnaar Zenium") — this is where a project is actually named, because `title` is generic ("4+1BHK Luxury Apartment") and there is no tags column at all. Owners misspell them, so match loosely: lib/catalog/find-product.ts. `internal_tags` and `auto_gen_settings` also live in here.
- `leads.custom_fields` — JSON stored as TEXT — it is a string, never an object. Parse it, or use readJsonObject from lib/flows/json-column.ts. Holds the qualification answers, next-action details, call bookkeeping and last_write_id.
- `automations.description` — JSON stored as TEXT: the whole flow graph. Never hand-write it — build it with buildFlow (lib/agent/tools/flows.ts).

## `ads`

created_at · description · id · image_url · price · title

## `agent_ad_campaigns`

agent_contribution · created_at · fb_adset_id · fb_campaign_id · id · org_id · status · subsidy_amount · total_budget · user_id

joins: org_id → organizations, user_id → profiles

## `assets`

caption · created_at · id · kie_task_id · master_creative_id · metadata · property_id · share_stats · status · type · url · user_id

joins: master_creative_id → master_creatives, user_id → profiles

## `automations`

created_at · description · icon_name · id · is_active · stats · title · user_id

joins: user_id → profiles

## `call_logs`

call_type · created_at · duration · id · lead_id · notes · phone_number · recording_url · started_at · status · user_id

joins: lead_id → leads, user_id → profiles

## `campaign_analyses`

analysis_text · campaign_id · created_at · id · metrics · recommendations · user_id

joins: campaign_id → campaigns, user_id → profiles

## `campaign_jobs`

campaign_id · created_at · id · message · payload · status · target_user_id · updated_at · user_id

joins: campaign_id → campaigns, user_id → profiles

## `campaigns`

budget_type · created_at · end_time · id · meta_ad_id · meta_adset_id · meta_campaign_id · name · start_time · status · total_budget · user_id

joins: user_id → profiles

## `creative_prompts`

created_at · id · is_used · organization_id · prompt_text · property_id · used_at

joins: organization_id → organizations

## `credit_transactions`

amount · category · created_at · description · id · user_id

joins: user_id → profiles

## `customer_holdings`

created_at · documents · fraction_id · id · purchase_date · purchase_price · user_id

joins: fraction_id → fractions, user_id → profiles

## `distribution_batches`

completed_count · created_at · id · master_image_url · status · total_count · user_id

joins: user_id → profiles

## `distribution_items`

agent_data · batch_id · created_at · email_sent · error_message · id · result_url · status · user_id

joins: user_id → profiles

## `external_agents`

address · business_name · contact_number · created_at · email · id · logo_url · user_id

joins: user_id → profiles

## `flagged_questions`

answer · channel · created_at · id · language · lead_id · question · resolved · translation · user_id

joins: lead_id → leads, user_id → profiles

## `fractions`

created_at · fraction_number · id · name · property_id · status

## `landing_pages`

booking_enabled · created_at · form_id · html_content · id · pixel_id · product_name · property_id · slug · title · updated_at · user_id

joins: user_id → profiles

## `lead_history`

action_type · created_at · description · id · lead_id · user_id

joins: lead_id → leads, user_id → profiles

## `leads`

ad_name · assigned_to · booked_time · booking_reminder_sent · budget · calling_enabled · campaign_id · created_at · csv_audience · custom_fields · email · external_id · facebook_created_at · facebook_lead_id · form_id · form_name · google_calendar_event_id · id · meet_link · name · next_followup · notes · phone · pipeline_stage · pixel_id · priority_status · property_id · reminder_15m_sent · reminder_1h_sent · reminder_24h_sent · reminder_4h_sent · source · status · summary · timeline · user_id · value · voice_call_id · voice_call_retry_count · voice_call_scheduled_at · voice_call_status · voice_call_summary · voice_call_transcript · voice_campaign_id · voice_recording_url · whatsapp_enabled

joins: campaign_id → campaigns, user_id → profiles, voice_campaign_id → voice_campaigns

## `master_creatives`

caption_template · created_at · id · is_active · layout_config · property_id · type · url

## `notifications`

action_link · created_at · id · is_read · message · title · type · user_id

joins: user_id → profiles

## `organization_members`

created_at · id · organization_id · role · user_id

joins: organization_id → organizations, user_id → profiles

## `organizations`

ad_subsidy_percentage · agent_limit · brand_color · business_model · created_at · custom_domain · id · master_adset_id · master_campaign_id · master_logo_url · name · xp_structure

## `posts`

content · created_at · excerpt · file_path · id · image_url · link_url · media_type · media_url · status · tags · title · user_id · youtube_url

joins: user_id → profiles

## `profiles`

accepted_terms · ad_account_id · ad_credits · address · agency_id · ai_ad_optimizations_used · ai_creatives_used · auto_call_new_leads · avatar_audio_url · avatar_description · avatar_url · badges · brand_color · business_info · business_landing_enabled · business_landing_hero_subtitle · business_landing_hero_title · business_landing_show_products · business_name · client_features · campaign_launches_used · character_audio_url · character_description · character_url · contact_number · created_at · credits · currency · current_streak · custom_domain · custom_prompt · domain_verify_status · domain_verify_token · elevenlabs_agent_id · elevenlabs_api_key · email · enable_distribution · enable_eod_report · facebook_token · facebook_url · full_name · google_booking_duration · google_booking_enabled · google_booking_hours · google_business_location_id · google_business_refresh_token · google_business_token · google_calendar_id · google_refresh_token · id · instagram_url · last_activity_date · last_ai_analysis · level · linkedin_id · linkedin_name · linkedin_token · linkedin_url · linkedin_urn · logo_url · mission_statement · old_voice_twilio_number · onboarding_completed · organization_id · parent_id · pixel_id · qualifying_enabled · qualifying_questions · remarketing_campaigns_used · role · selected_page_id · selected_page_name · selected_page_token · selected_text_llm · selected_templates · seo_articles_used · storage_bytes_used · subscription_plan · subscription_status · subscription_valid_until · total_xp · usage_reset_date · voice_name · voice_provider · voice_twilio_number · voice_twilio_sid · voice_twilio_token · webhook_token_99acres · whatsapp_access_token · whatsapp_business_account_id · whatsapp_buttons · whatsapp_catalogue_button_text · whatsapp_connected_at · whatsapp_personal_number · whatsapp_phone_number · whatsapp_phone_number_id · whatsapp_waba_id · whitelabel_domain · whitelabel_verify_status · whitelabel_verify_token · youtube_refresh_token · youtube_token · youtube_url

joins: organization_id → organizations

## `properties`

address · auto_generate · brochure_url · configurations · created_at · description · floor_plan_url · id · image_url · images · marketing_copy_template · master_creatives · meta_campaign_id · meta_campaign_status · organization_id · price · property_type · rera_number · show_on_landing_page · status · template_adset_id · template_campaign_id · title · user_id · youtube_url

joins: organization_id → organizations, user_id → profiles

## `push_subscriptions`

auth · catalog_owner_id · created_at · endpoint · id · p256dh · user_id

joins: user_id → profiles

## `qualification_forms`

created_at · custom_questions · fields · id · name · user_id

joins: user_id → profiles

## `reference_creatives`

category · created_at · id · url · user_id

joins: user_id → profiles

## `transactions`

ad_id · amount · created_at · order_id · payment_id · provider_reference_id · status · user_id

joins: ad_id → ads, user_id → profiles

## `video_tasks`

aspect_ratio · asset_id · audio_url · created_at · current_index · final_caption · id · last_error · last_successful_task_id · last_task_id · prompts · property_id · retry_count · status · updated_at · user_id · video_model

joins: asset_id → assets, user_id → profiles

## `voice_campaigns`

audience_filter · created_at · custom_prompt · id · name · status · user_id

joins: user_id → profiles

## `wallet_transactions`

amount · created_at · description · id · provider_reference_id · status · type · user_id

joins: user_id → profiles

## `wallets`

balance · currency · updated_at · user_id

joins: user_id → profiles

## `whatsapp_broadcast_recipients`

broadcast_id · created_at · error_message · id · lead_id · phone_number · sent_at · status · user_id

joins: lead_id → leads, user_id → profiles

## `whatsapp_broadcasts`

created_at · id · recipient_property_id · recipient_stage · scheduled_at · sent_at · status · template_name · title · user_id

joins: user_id → profiles

## `whatsapp_chats`

created_at · current_flow_id · current_question_index · flow_answers · flow_completed · id · last_message_text · lead_id · qualifying_flow_active · recipient_name · recipient_phone · unread_count · updated_at · user_id

joins: lead_id → leads, user_id → profiles

## `whatsapp_flows`

campaign_name · created_at · delay_minutes · description · header_media_url · icon_name · id · is_active · property_id · template_body · template_name · title · user_id · variables_mapping

joins: user_id → profiles

## `whatsapp_messages`

chat_id · created_at · direction · id · media_type · media_url · message_text

joins: chat_id → whatsapp_chats

## `whatsapp_question_flows`

created_at · id · is_active · linked_campaign_id · name · questions · user_id

joins: user_id → profiles

