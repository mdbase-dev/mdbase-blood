import {i18nConfig} from './packages/i18n/scripts/config.mjs';
const config=i18nConfig({include:['<rootDir>/src']});
export default {...config,catalogs:['src/i18n','packages/ui'].map(dir=>({path:'<rootDir>/'+dir+'/locales/{locale}/messages',include:['<rootDir>/'+dir]}))};
