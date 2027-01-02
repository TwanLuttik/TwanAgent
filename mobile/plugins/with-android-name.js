// Sets the launcher name on Android without renaming the generated project.
const { AndroidConfig, withStringsXml } = require("expo/config-plugins");

module.exports = (config, name) =>
  withStringsXml(config, (c) => {
    c.modResults = AndroidConfig.Strings.setStringItem([{ $: { name: "app_name" }, _: name }], c.modResults);
    return c;
  });
