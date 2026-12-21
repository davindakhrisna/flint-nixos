{lib, ...}: {
  disko.devices = {
    disk = {
      server = {
        type = "disk";
        device = lib.mkDefault "/dev/disk/by-id/ata-TOSHIBA_MQ01ABF050_17MLSM76S";
        content = {
          type = "gpt";
          partitions = {
            boot = {
              size = "1M";
              type = "EF02";
            };
            ESP = {
              size = "1G";
              type = "EF00";
              content = {
                type = "filesystem";
                preCreateHook = ''wipefs --all "$device"'';
                format = "vfat";
                mountpoint = "/boot";
                mountOptions = ["umask=0077"];
              };
            };
            swap = {
              size = "4G";
              type = "8200";
              content = {
                type = "swap";
                preCreateHook = ''wipefs --all "$device"'';
                randomEncryption = true;
                resumeDevice = false;
              };
            };
            root = {
              size = "100%";
              content = {
                type = "filesystem";
                preCreateHook = ''wipefs --all "$device"'';
                format = "ext4";
                mountpoint = "/";
              };
            };
          };
        };
      };
    };
  };
}
