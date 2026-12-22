/** The only Tirion profile the confined image needs: loopback bridge, one model, no credential. */
export function gatewayProfile(model: string): string {
  if (!/^[\w./:@-]{1,200}$/.test(model)) throw new Error('Invalid gateway model ID');
  return `schema_version = 1

[provider_profiles.gateway]
service = "openai_compatible"
base_url = "http://127.0.0.1:8765/v1"
wire_api = "chat"
authentication = { primary = { source = "none" } }

[model_profiles.nightcrew]
provider_profile = "gateway"
base_model = "${model}"

[roles]
build = "nightcrew"
`;
}
