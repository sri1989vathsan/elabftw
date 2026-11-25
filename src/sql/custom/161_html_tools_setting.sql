-- Fork migration 161: the sysadmin's switch for the whole HTML tools feature (Administration, HTML tools). OFF on a fresh install: nothing of the
-- feature shows or is served until a sysadmin turns it on. The per-tool enable flags of html_tools are not touched by the switch.
INSERT IGNORE INTO `config` (`conf_name`, `conf_value`) VALUES ('custom_html_tools_enabled', '0');
