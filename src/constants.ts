export const CHARACTER_LIMIT = 25000;

export const MENU_SERVICE_URL = "https://subscription.cookunity.com/menu-service/graphql";
export const SUBSCRIPTION_URL = "https://subscription.cookunity.com/subscription-back/graphql/user";
export const SDUI_URL = "https://subscription.cookunity.com/sdui-service";

export const AUTH_BASE_URL = "https://auth.cookunity.com";
export const AUTH_CLIENT_ID = "E3AWy6rDb3S3ErYliO64fnY171Ec1xhf";
export const AUTH_REALM = "cookunity";

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

export enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}
/** Above a whole menu, so a caller that filters in code downloads it once. */
export const MAX_MENU_PAGE_SIZE = 1000;
