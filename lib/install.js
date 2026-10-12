import {createInstaller} from 'mqtt-interfaces-core';

export const SERVICE = 'workspace2mqtt';
export const ENV_PREFIX = 'WORKSPACE2MQTT';

const installer = createInstaller({
    service: SERVICE,
    envPrefix: ENV_PREFIX,
    description: `${SERVICE} %i - Google Workspace mail and calendar to MQTT bridge`,
    documentation: 'https://github.com/handijk/workspace2mqtt',
    serviceExtra: [],
});

export const {unitFile, envFile, installService, uninstallService, handle} = installer;
